import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CustomerNotification } from '../../desktop-notifications'
import * as disk from '../../disk-space'
import type { FirstRunProvider } from '../../first-run/default-tool'
import { assertHarnessDiskSpace } from '../../harness-install'
import { InstallAccountGateError } from '../../install-account-gate'
import type { InstallationQueueWaitNotice } from '../../installation-queue'
import { installationQueueWaitingMessage } from '../../installation-queue-copy'
import { createRemoteFeatureGate } from '../../remote-feature-gate'
import { toolInstallOffMessage } from '../../remote-features'
import type { RendererMessageTarget } from '../../system-service'
import type { AgentToolId, AgentToolStatus } from '../../ui-bridge/core/agents-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { FirstRunInstallState } from '../../ui-bridge/core/first-run-contract'
import { usageEventForOperation, type UsageOperation } from '../../usage-stats'
import { createAgentsRuntime } from './agents'
import { createFirstRunRuntime } from './first-run'
import type { UiDomainEnvironment } from './types'

// 首页和「AI 智能体」两页接在同一个软件里：照客户的步骤点，看两边说的是不是一回事。安装本身是假的，不碰这台电脑。

const operations = vi.hoisted(() => ({ run: null as ((channel: string, args: readonly unknown[], target: unknown) => Promise<unknown>) | null }))
vi.mock('electron', () => ({ app: { on: vi.fn(), removeListener: vi.fn() }, dialog: {}, shell: {} }))
vi.mock('../../agents/deepseek-desktop', () => ({
  createDeepSeekDesktop: () => ({ inspect: async () => ({ supported: true, installed: false }), launch: vi.fn() }),
}))
vi.mock('../../agents/host-operations', () => ({
  createHostOperations: () => ({
    run: (channel: string, args: readonly unknown[], target: unknown) => operations.run!(channel, args, target), assertInstallAccount: async () => undefined, dispose: vi.fn(),
  }),
}))

const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

const quietNotice: InstallationQueueWaitNotice = { waiting: () => undefined }

/** 一台电脑：装了什么、装到一半的都留在这里，软件关了重开还是它。 */
function createComputer() {
  const userDataDirectory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-install-pages-'))
  directories.push(userDataDirectory)
  return {
    userDataDirectory, installed: new Set<string>(), nodeVersion: 'v24.22.3' as string | null, chosen: null as string | null, openedBefore: false,
    /** 账号站点连得上。连不上时读不到型号，对话那边分不清装没装，三家都说连不上。 */
    online: true,
    /** 真电脑上看一遍装没装要几秒，配置和 DeepSeek 先看完。 */
    scanMs: 0,
    /** 看过几遍；`scanning` 没完之前，这一遍出不来结果。 */
    scans: 0,
    scanning: Promise.resolve(),
    /** 首页装之前要问一遍要不要授权，问完之前停在这里。 */
    inspecting: Promise.resolve(),
  }
}

interface RunningInstall {
  readonly name: string
  readonly target: RendererMessageTarget
  finish(): void
  fail(error: Error): void
}

type CancelOutcome = { cancelled: boolean; reason: string | null }

function openApp(computer: ReturnType<typeof createComputer>) {
  let lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  const installs: RunningInstall[] = []
  const listeners = new Set<() => void>()
  let tail: Promise<void> = Promise.resolve()
  let busy = 0

  /** 跟真的安装队列一样，一次只装一个。 */
  async function enqueue(name: string, target: RendererMessageTarget, signal: AbortSignal | null, notice: InstallationQueueWaitNotice): Promise<void> {
    if (busy > 0) notice.waiting?.()
    busy += 1
    const previous = tail
    let release!: () => void
    tail = new Promise<void>((resolve) => { release = resolve })
    try {
      await previous
      signal?.throwIfAborted()
      notice.started?.()
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('安装已取消')), { once: true })
        installs.push({ name, target, finish: resolve, fail: reject })
      })
      computer.installed.add(name)
    } finally {
      busy -= 1
      release()
    }
    for (const listener of [...listeners]) listener()
  }

  const cli = (name: string) => ({ installed: computer.installed.has(name), version: '1.0.0', installSource: 'npm', uninstall: { available: false } })
  operations.run = async (channel, args, target) => {
    switch (channel) {
      case 'config:get': return { workspace: '', providers: {} }
      case 'external-clients:scan': return []
      case 'antigravity:inspect': return { supported: false }
      case 'cli:install': return enqueue(String(args[0]), target as RendererMessageTarget, null, {
        waiting: () => (target as RendererMessageTarget).send('cli:install-progress', { provider: args[0], message: installationQueueWaitingMessage }),
      })
      default: throw new Error(`unexpected ${channel}`)
    }
  }
  const systemService = {
    windowsExecutionMode: 'same-user',
    harnessRuntime: {
      inspect: () => computer.inspecting.then(() => ({ installedVersion: null, nodeVersion: computer.nodeVersion, ready: computer.installed.has('deepseek') })),
      install: (work: { signal: AbortSignal }, target: RendererMessageTarget, notice: InstallationQueueWaitNotice = quietNotice) => enqueue('deepseek', target, work.signal, notice),
    },
    installCli: (id: string, target: RendererMessageTarget) => enqueue(id, target, null, quietNotice),
    cancelCliInstall: vi.fn((id: string): CancelOutcome => {
      installs.filter(({ name }) => name === id).at(-1)?.fail(new Error('安装已取消'))
      return { cancelled: true, reason: null }
    }),
    scanSystem: () => new Promise((resolve) => { computer.scans += 1; setTimeout(resolve, computer.scanMs) }).then(() => computer.scanning).then(() => ({ clis: { codex: cli('codex'), claude: cli('claude'), grok: cli('grok') }, desktopApps: {} })),
    readStoredConfig: () => ({}),
    subscribeToolsChanged(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const provider = (id: string, displayName: string, tool: string): FirstRunProvider => ({
    id, displayName, homepageFeatured: true, availability: !computer.online ? 'unavailable' : computer.installed.has(tool) ? 'ready' : 'not-installed', billingSource: { activeSource: 'xingmang-account' },
  })
  const notifyWhenAway = vi.fn((_notice: CustomerNotification) => 'requested' as const)
  const observeOperation = vi.fn((operation: UsageOperation) => usageEventForOperation(operation))
  const remoteFeatures = createRemoteFeatureGate()
  const assertCanInstall = vi.fn(async (_signal?: AbortSignal) => {})
  const environment = {
    platform: 'win32', userDataDirectory: computer.userDataDirectory, systemService, mainWindow: () => null, notifyWhenAway,
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    readAccountLease: () => lease,
    captureAccount: () => ({ lease, isCurrent: () => true }),
    accountWork: { queue: () => ({ signal: new AbortController().signal, run: <T>(operation: () => Promise<T>) => operation(), isCurrent: () => true, release: () => undefined }) },
    accountSessionReady: new Promise(() => undefined),
    billing: { service: { subscribe: () => () => undefined } },
    remoteFeatures,
    hostOptions: { externalShell: { openPath: vi.fn() }, observeOperation, remoteFeatures, installAccountCheck: { assertCanInstall } },
    launch: { hadPriorRun: computer.openedBefore, currentVersion: '1.0.0', installedRelease: { justUpdated: false, previousVersion: null } },
  } as unknown as UiDomainEnvironment
  const listProviders = vi.fn(async () => [provider('dsh', 'DeepSeek', 'deepseek'), provider('codex', 'Codex', 'codex'), provider('claude', 'Claude Code', 'claude')])
  const home = createFirstRunRuntime(environment, {
    chat: {
      listProviders,
      getProviderHistory: async () => ({ chosen: computer.chosen, newest: null }),
      whenReady: async () => undefined,
      saveDefaultProvider: async (_lease, id) => { computer.chosen = id },
      createConversation: vi.fn() as never, submitTurn: vi.fn() as never,
    },
    whenToolReady: async () => ({ status: 'ready' }),
    subscribeToolsChanged: systemService.subscribeToolsChanged,
  })
  const agents = createAgentsRuntime(environment)

  async function changeLogin(userChanged: boolean) {
    const previous = lease
    await home.quiesce?.()
    lease = { ...previous, sessionRevision: previous.sessionRevision + 1, userId: userChanged ? 8 : previous.userId }
    const change = { previous, lease, userChanged }
    home.accountChanged?.(change)
    agents.accountChanged?.(change)
    home.transitionSettled?.()
    agents.transitionSettled?.()
  }

  async function onHome(): Promise<FirstRunInstallState> {
    const result = await home.service.getState()
    if (!result.ok) throw new Error(result.error.code)
    return result.data.installState
  }
  /** 默认那一家以外的，首页选中它时写的那一条。 */
  async function onHomeOther(providerId: string): Promise<FirstRunInstallState | undefined> {
    const result = await home.service.getState()
    return result.ok ? result.data.otherInstalls?.find((state) => state.providerId === providerId) : undefined
  }
  /** 断网、连上了，工具那边都会喊一声。 */
  function setOnline(online: boolean): void {
    computer.online = online
    for (const listener of [...listeners]) listener()
  }
  async function onAgents(id: AgentToolId): Promise<AgentToolStatus | undefined> {
    const result = await agents.service.getSnapshot()
    return result.ok ? result.data.tools.find((tool) => tool.id === id)?.status : undefined
  }
  async function detected(): Promise<void> {
    await vi.waitFor(async () => expect((await onAgents('claude'))?.kind).toBe('not-installed'))
    await vi.waitFor(async () => expect((await onAgents('deepseek'))?.kind).not.toBe('checking'))
  }
  /** 退出软件：正在装的被一起停掉。 */
  async function quit(): Promise<void> {
    computer.openedBefore = true
    await Promise.all([home.prepareToQuit?.(), agents.prepareToQuit?.()])
    home.dispose?.()
    agents.dispose?.()
    for (const install of installs) install.fail(new Error('进程已结束'))
    await new Promise((resolve) => { setTimeout(resolve, 0) })
  }
  /** 从现在起，「AI 智能体」这一页先后显示过什么；一样的只记一次。 */
  function watchAgents(id: AgentToolId): string[] {
    const seen: string[] = []
    agents.service.subscribe((event) => {
      if (event.type !== 'snapshot-changed') return
      const { kind } = event.snapshot.tools.find((tool) => tool.id === id)!.status
      if (seen.at(-1) !== kind) seen.push(kind)
    })
    return seen
  }
  const told = () => notifyWhenAway.mock.calls.map(([{ title }]) => title)
  return { home, agents, installs, systemService, listProviders, onHome, onHomeOther, setOnline, onAgents, detected, watchAgents, told, observeOperation, remoteFeatures, assertCanInstall, changeLogin, quit }
}

describe('installing a tool while two pages show it', () => {
  it.each(['login', 'recharge'] as const)('does not keep a %s block after signing in or moving to another account', async (gate) => {
    const computer = createComputer()
    computer.openedBefore = true
    computer.chosen = 'codex'
    const app = openApp(computer)
    try {
      await app.onHome()
      await app.detected()
      app.assertCanInstall.mockRejectedValueOnce(new InstallAccountGateError(gate))
      await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(async () => expect((await app.onHome()).phase).toBe('failed'))
      await app.changeLogin(gate === 'recharge')
      expect((await app.onHome()).phase).not.toBe('failed')
      expect(await app.onAgents('codex')).not.toHaveProperty('kind', 'failed')
      expect(app.installs).toHaveLength(0)
    } finally {
      await app.quit()
    }
  })

  it('does not erase a home failure on a scan that still finds the tool missing', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    try {
      await app.onHome()
      await app.detected()
      await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      app.installs[0].fail(new Error('ETIMEDOUT'))
      await vi.waitFor(async () => expect((await app.onHome()).networkTimeout).toBe(true))
      await app.home.service.retryDefaultToolInstall({ providerId: 'dsh' })
      await app.agents.service.recheck()
      await app.detected()
      expect(await app.onHomeOther('codex')).toMatchObject({ phase: 'failed', networkTimeout: true })
      computer.installed.add('codex')
      await app.agents.service.recheck()
      await vi.waitFor(async () => expect((await app.onAgents('codex'))?.kind).toBe('installed'))
      expect(await app.onHomeOther('codex')).toBeUndefined()
    } finally {
      await app.quit()
    }
  })

  it.each([
    ['login', 'sign-in'], ['recharge', 'topup'],
  ] as const)('points both pages to the account action after a %s refusal from either installer', async (gate, actionHint) => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    try {
      await app.onHome()
      await app.detected()
      app.assertCanInstall.mockRejectedValueOnce(new InstallAccountGateError(gate))
      await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(async () => expect((await app.onHome()).phase).toBe('failed'))
      expect(app.installs).toHaveLength(0)
      expect(await app.onHome()).toMatchObject({ actionHint })
      expect(await app.onAgents('codex')).toMatchObject({ kind: 'failed', actionHint })

      await app.agents.service.install({ toolIds: ['claude'] })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      app.installs[0].fail(new InstallAccountGateError(gate))
      await vi.waitFor(async () => expect((await app.onAgents('claude'))?.kind).toBe('failed'))
      expect(await app.onAgents('claude')).toMatchObject({ actionHint })
      expect(await app.onHomeOther('claude')).toMatchObject({ phase: 'failed', actionHint })
    } finally {
      await app.quit()
    }
  })

  it.each(['before', 'after'])('remembers a home timeout %s switching tools until the retry is cancelled or succeeds', async (when) => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    try {
      await app.onHome()
      await app.detected()
      await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      const codex = app.installs[0]
      codex.target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent: 20 })
      if (when === 'before') {
        codex.fail(new Error('ETIMEDOUT'))
        await vi.waitFor(async () => expect((await app.onHome()).networkTimeout).toBe(true))
      }
      await app.home.service.retryDefaultToolInstall({ providerId: 'claude' })
      if (when === 'after') codex.fail(new Error('ETIMEDOUT'))
      await vi.waitFor(() => expect(app.installs[1]?.name).toBe('claude'))
      app.installs[1].finish()
      await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ providerId: 'claude', phase: 'ready' }))
      expect(await app.onAgents('codex')).toMatchObject({ kind: 'failed', reason: 'network', networkTimeout: true })
      const other = await app.onHomeOther('codex')
      expect(other).toMatchObject({ phase: 'failed', failureKind: 'network', networkTimeout: true })
      expect(other).not.toHaveProperty('retryPage')

      await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(() => expect(app.installs[2]?.name).toBe('codex'))
      if (when === 'before') await app.agents.service.cancelInstall({ toolId: 'codex' })
      else app.installs[2].finish()
      await vi.waitFor(async () => expect((await app.onHome()).phase).toBe(when === 'before' ? 'idle' : 'ready'))
      expect(await app.onAgents('codex')).not.toHaveProperty('kind', 'failed')
    } finally {
      await app.quit()
    }
  })

  it.each([
    ['relocated app data', 'D:\\private\\data', 'D 盘', 700],
    ['a tighter temporary volume', 'E:\\private\\app', 'E 盘', 400],
    ['an unidentified volume', '/private/app', null, 400],
  ] as const)('keeps the DeepSeek preflight reading on both pages with %s', async (_case, measuredPath, volumeLabel, otherMiB) => {
    const computer = createComputer()
    computer.chosen = 'claude'
    computer.openedBefore = true
    const app = openApp(computer)
    const reading = { measuredPath, availableBytes: 700 * 1024 ** 2, totalBytes: 10 * 1024 ** 3, deviceId: 2 }
    const read = vi.spyOn(disk, 'readDiskSpace').mockResolvedValue({
      ...reading, measuredPath: 'C:\\private\\temp', availableBytes: otherMiB * 1024 ** 2,
    })
    app.systemService.harnessRuntime.install = () => assertHarnessDiskSpace({
      userDataDirectory: computer.userDataDirectory, windowsExecutionMode: 'same-user',
    }, async () => reading)
    try {
      await app.onHome()
      await app.detected()
      await app.agents.service.install({ toolIds: ['deepseek'] })
      await vi.waitFor(async () => expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'failed', reason: 'disk-space' }))
      const agent = await app.onAgents('deepseek')
      const home = await app.onHomeOther('dsh')
      const diskSpace = { availableBytes: reading.availableBytes, requiredBytes: 1024 ** 3, volumeLabel }
      expect(agent).toMatchObject({ diskSpace })
      expect(home).toMatchObject({ phase: 'failed', failureKind: 'disk-space', retryPage: 'agents', diskSpace })
      expect(JSON.stringify([agent, home])).not.toContain('private')
      expect(read).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
      await app.quit()
    }
  })

  it.each(['deepseek', 'codex'] as const)('only falls back to the shared disk check for a generic installer failure on %s', async (id) => {
    const app = openApp(createComputer())
    const read = vi.spyOn(disk, 'readDiskSpace').mockResolvedValue({
      measuredPath: 'C:\\private\\temp', availableBytes: 400 * 1024 ** 2, totalBytes: 10 * 1024 ** 3, deviceId: 1,
    })
    try {
      await app.detected()
      await app.agents.service.install({ toolIds: [id] })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      app.installs[0].fail(new Error('ENOSPC'))
      await vi.waitFor(async () => expect(await app.onAgents(id)).toMatchObject({ kind: 'failed', reason: 'disk-space' }))
      const status = await app.onAgents(id)
      if (id === 'deepseek') expect(status).not.toHaveProperty('diskSpace')
      else expect(status).toMatchObject({ diskSpace: { volumeLabel: 'C 盘', availableBytes: 400 * 1024 ** 2 } })
    } finally {
      read.mockRestore()
      await app.quit()
    }
  })

  it('checks the private DeepSeek volume before starting a home install even when temp is tighter', async () => {
    const computer = createComputer()
    const app = openApp(computer)
    const root = path.join(computer.userDataDirectory, 'harness', 'dsh')
    const read = vi.spyOn(disk, 'readDiskSpace').mockImplementation(async (target) => ({
      measuredPath: target === root ? 'D:\\private\\data' : 'C:\\private\\temp',
      availableBytes: (target === root ? 700 : 400) * 1024 ** 2, totalBytes: 10 * 1024 ** 3, deviceId: 1,
    }))
    try {
      await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'failed', failureKind: 'disk-space' }))
      expect(await app.onHome()).toMatchObject({
        providerId: 'dsh', problemCode: 'P01-ds-ck-disk',
        diskSpace: { volumeLabel: 'D 盘', requiredBytes: 1024 ** 3, availableBytes: 700 * 1024 ** 2 },
      })
      expect(app.installs).toEqual([])
    } finally {
      read.mockRestore()
      await app.quit()
    }
  })

  it('keeps the second DeepSeek space check if the install volume fills after the home check', async () => {
    const computer = createComputer()
    const app = openApp(computer)
    const free = { measuredPath: 'D:\\private\\data', availableBytes: 3 * 1024 ** 3, totalBytes: 10 * 1024 ** 3, deviceId: 2 }
    const read = vi.spyOn(disk, 'readDiskSpace').mockResolvedValue(free)
    app.systemService.harnessRuntime.install = () => assertHarnessDiskSpace({
      userDataDirectory: computer.userDataDirectory, windowsExecutionMode: 'same-user',
    }, async () => ({ ...free, availableBytes: 700 * 1024 ** 2 }))
    try {
      await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'failed', failureKind: 'disk-space' }))
      expect(await app.onHome()).toMatchObject({
        diskSpace: { volumeLabel: 'D 盘', requiredBytes: 1024 ** 3, availableBytes: 700 * 1024 ** 2 },
      })
    } finally {
      read.mockRestore()
      await app.quit()
    }
  })

  it.each(['home', 'agents'] as const)('counts only the final failure on the page that owns the install (%s)', async (page) => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    try {
      await app.onHome()
      await app.detected()
      if (page === 'agents') await app.agents.service.install({ toolIds: ['codex'] })
      else await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      const install = app.installs[0]
      for (const percent of [15, 20]) install.target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent })
      expect(app.observeOperation).not.toHaveBeenCalled()
      install.fail(new Error('read ECONNRESET https://private.invalid/'))
      await vi.waitFor(() => expect(app.told()).toEqual(['Codex 未能安装']))
      await app.onHome()
      await app.onAgents('codex')
      expect(app.observeOperation.mock.results.map(({ value }) => value)).toEqual([
        { kind: 'install', target: 'codex', category: 'network', detail: { step: 'download', reason: 'interrupted' } },
      ])
    } finally {
      await app.quit()
    }
  })

  it.each([
    ['failed', 'ready', ['codex']],
    ['failed', 'failed', ['codex', 'claude']],
    ['cancelled', 'ready', []],
    ['ready', 'ready', []],
  ] as const)('counts each home install once after switching from Codex (%s) to Claude Code (%s)', async (first, second, failed) => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    try {
      await app.onHome()
      await app.detected()
      await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(() => expect(app.installs.map(({ name }) => name)).toEqual(['codex']))
      const codex = app.installs[0]
      codex.target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent: 20 })
      await app.home.service.retryDefaultToolInstall({ providerId: 'claude' })
      await vi.waitFor(async () => expect(await app.onAgents('claude')).toMatchObject({ kind: 'running' }))
      expect(await app.onAgents('codex')).toMatchObject({ kind: 'running', step: 'download' })
      if (first === 'cancelled') {
        expect(await app.agents.service.cancelInstall({ toolId: 'codex' })).toMatchObject({ ok: true })
      } else if (first === 'failed') codex.fail(new Error('read ECONNRESET'))
      else codex.finish()

      await vi.waitFor(() => expect(app.installs.map(({ name }) => name)).toEqual(['codex', 'claude']))
      expect((await app.onHome()).providerId).toBe('claude')
      const claude = app.installs[1]
      claude.target.send('cli:install-progress', { provider: 'claude', stage: 'download', percent: 10 })
      if (second === 'failed') claude.fail(new Error('read ECONNRESET'))
      else claude.finish()
      await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ providerId: 'claude', phase: second }))
      expect(app.observeOperation.mock.results.map(({ value }) => value)).toEqual(failed.map((target) => ({
        kind: 'install', target, category: 'network', detail: { step: 'download', reason: 'interrupted' },
      })))
    } finally {
      await app.quit()
    }
  })

  it.each([
    ['home', 'needs-restart'], ['agents', 'needs-restart'],
    ['home', 'network'], ['agents', 'network'],
  ] as const)('counts DeepSeek download failures but not required restarts (%s, %s)', async (page, reason) => {
    const app = openApp(createComputer())
    try {
      await app.detected()
      if (page === 'agents') await app.agents.service.install({ toolIds: ['deepseek'] })
      else await app.onHome()
      await vi.waitFor(() => expect(app.installs.map(({ name }) => name)).toEqual(['deepseek']))
      const install = app.installs[0]
      const restart = reason === 'needs-restart'
      if (restart) install.target.send('runtime:node-install-progress', { phase: 'installing' })
      else install.target.send('harness:install-progress', { phase: 'downloading', percent: 20 })
      install.fail(new Error(restart ? '请重启电脑后再安装 DeepSeek Harness' : 'read ECONNRESET'))
      if (page === 'agents') {
        await vi.waitFor(async () => expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'failed', reason }))
      } else {
        await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: restart ? 'needs-restart' : 'failed' }))
      }
      expect(app.observeOperation.mock.results.map(({ value }) => value)).toEqual(restart ? [] : [
        { kind: 'install', target: 'deepseek', category: 'network', detail: { step: 'download', reason: 'interrupted' } },
      ])
    } finally {
      await app.quit()
    }
  })

  it.each(['home', 'agents'] as const)('keeps both pages informed while a cancelled system installer finishes (%s)', async (page) => {
    const app = openApp(createComputer())
    let finish!: () => void
    let target!: RendererMessageTarget
    const held = new Promise<void>((resolve) => { finish = resolve })
    app.systemService.harnessRuntime.install = async (work, progress) => {
      target = progress
      progress.send('runtime:node-install-progress', { phase: 'installing' })
      await held
      work.signal.throwIfAborted()
    }
    try {
      if (page === 'home') await app.onHome()
      else {
        await app.detected()
        await app.agents.service.install({ toolIds: ['deepseek'] })
      }
      await vi.waitFor(() => expect(target).toBeDefined())
      expect(await app.onHome()).toMatchObject({ phase: 'installing-runtime' })
      expect(await app.agents.service.cancelInstall({ toolId: 'deepseek' })).toMatchObject({ ok: true })
      target.send('runtime:node-install-progress', { phase: 'complete', percent: 100 })
      expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'running', step: 'cancelling', percent: null, cancellable: false })
      expect(await app.onHome()).toMatchObject({ phase: 'installing-runtime', step: 'cancelling', progressPercent: null })
      finish()
      await vi.waitFor(async () => expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'not-installed' }))
      await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'idle' }))
    } finally {
      finish()
      await app.quit()
    }
  })

  it('shows the automatic DeepSeek install on both pages, step by step, with a number only when there is one', async () => {
    const app = openApp(createComputer())
    await app.onHome()
    await app.detected()
    await vi.waitFor(() => expect(app.installs.map(({ name }) => name)).toEqual(['deepseek']))
    await vi.waitFor(async () => expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'running', task: 'install', percent: null }))

    app.installs[0].target.send('runtime:node-install-progress', { phase: 'downloading', percent: 42 })
    expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'running', step: 'runtime', percent: 42 })
    expect(await app.onHome()).toMatchObject({ phase: 'installing-runtime', step: 'runtime', progressPercent: 42 })
    app.installs[0].target.send('harness:install-progress', { phase: 'downloading' })
    expect(await app.onAgents('deepseek')).toMatchObject({ step: 'download', percent: null })
    expect(await app.onHome()).toMatchObject({ step: 'download', progressPercent: null })
    app.installs[0].target.send('harness:install-progress', { phase: 'verifying' })
    expect(await app.onAgents('deepseek')).toMatchObject({ step: 'install', percent: null })
    expect(await app.onHome()).toMatchObject({ step: 'install', progressPercent: null })

    app.installs[0].finish()
    await vi.waitFor(async () => expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'installed' }))
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'ready' }))
    await app.quit()
  })

  // 第八个测试包：Codex 装到一半断网，「AI 智能体」写「安装未完成」，首页写「暂不可用」，点了重试还这样。
  it('says on the home page too that an install broke off with the network, and recovers by itself', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.setOnline(false)
    expect(await app.onHomeOther('codex')).toBeDefined()
    app.installs[0].fail(new Error('getaddrinfo ENOTFOUND registry'))
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'failed', reason: 'network' }))
    await vi.waitFor(async () => expect(await app.onHomeOther('codex')).toMatchObject({ phase: 'failed', failureKind: 'network', retryPage: 'agents' }))

    // 还断着的时候再试一次，又没成。
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(2))
    expect(await app.onHomeOther('codex')).not.toMatchObject({ phase: 'failed' })
    app.installs[1].fail(new Error('something nobody knows'))
    await vi.waitFor(async () => expect(await app.onHomeOther('codex')).toMatchObject({ phase: 'failed', failureKind: 'unknown', retryPage: 'agents' }))

    app.setOnline(true)
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(3))
    app.installs[2].finish()
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'installed' }))
    expect(await app.onHomeOther('codex')).toBeUndefined()
    await app.quit()
  })

  it('says the same about the tool the home page uses by default, and installs nothing by itself when the network is back', async () => {
    const computer = createComputer()
    computer.openedBefore = true
    computer.chosen = 'codex'
    const app = openApp(computer)
    expect(await app.onHome()).toMatchObject({ providerId: 'codex', phase: 'idle' })
    await app.detected()
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.setOnline(false)
    app.installs[0].fail(new Error('getaddrinfo ENOTFOUND registry'))
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'failed', failureKind: 'network', retryPage: 'agents' }))
    app.setOnline(true)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(await app.onHome()).toMatchObject({ phase: 'failed' })
    expect(app.installs).toHaveLength(1)
    // 在那一页点「重新检测」，那句失败两页一起收掉。
    await app.agents.service.recheck()
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toEqual({ kind: 'not-installed' }))
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'idle' }))
    await app.quit()
  })

  it('does not call a cancelled install unfinished', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.setOnline(false)
    await app.agents.service.cancelInstall({ toolId: 'codex' })
    app.installs[0].fail(new Error('进程已结束'))
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toEqual({ kind: 'not-installed' }))
    expect(await app.onHomeOther('codex')).toBeUndefined()
    await app.quit()
  })

  it.each(['agents', 'home'] as const)('only ever goes forward through the steps, whichever page (%s) started it', async (page) => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    if (page === 'agents') await app.agents.service.install({ toolIds: ['codex'] })
    else await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    const steps: string[] = []
    for (const [channel, payload] of [
      ['cli:install-progress', { provider: 'codex', stage: 'version' }],
      ['runtime:node-install-progress', { phase: 'installing' }],
      ['runtime:node-install-progress', { phase: 'complete' }],
      ['cli:install-progress', { provider: 'codex', stage: 'download' }],
      ['cli:install-progress', { provider: 'codex', stage: 'verify' }],
      ['cli:install-progress', { provider: 'codex', stage: 'switch-route' }],
      ['cli:install-progress', { provider: 'codex', stage: 'download' }],
      ['cli:install-progress', { provider: 'codex', stage: 'install' }],
    ] as const) {
      app.installs[0].target.send(channel, payload)
      const status = await app.onAgents('codex')
      if (status?.kind === 'running' && steps.at(-1) !== status.step) steps.push(status.step)
    }
    expect(steps).toEqual(['runtime', 'download', 'install'])
    await app.quit()
  })

  // 清单第 3 条：装到一半退出再打开，首页写「正在安装」，「AI 智能体」却是「安装」按钮。
  it('goes on with DeepSeek after quitting in the middle, and both pages say so while it really does', async () => {
    const computer = createComputer()
    const first = openApp(computer)
    await first.onHome()
    await vi.waitFor(() => expect(first.installs).toHaveLength(1))
    await first.quit()

    const second = openApp(computer)
    await second.onHome()
    await second.detected()
    await vi.waitFor(() => expect(second.installs.map(({ name }) => name)).toEqual(['deepseek']))
    second.installs[0].target.send('harness:install-progress', { phase: 'downloading', percent: 40 })
    expect(await second.onHome()).toMatchObject({ providerId: 'dsh', step: 'download', progressPercent: 40 })
    expect((await second.onHome()).interrupted).toBeUndefined()
    expect(await second.onAgents('deepseek')).toMatchObject({ kind: 'running', task: 'install', step: 'download', percent: 40 })

    second.installs[0].finish()
    await vi.waitFor(async () => expect(await second.onHome()).toMatchObject({ phase: 'ready' }))
    await vi.waitFor(async () => expect(await second.onAgents('deepseek')).toMatchObject({ kind: 'installed' }))
    await second.quit()
  })

  it('says on both pages that DeepSeek waits for permission, and installing on neither', async () => {
    const computer = createComputer()
    computer.nodeVersion = null
    const app = openApp(computer)
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'waiting-elevation' }))
    await app.detected()
    expect(await app.onAgents('deepseek')).toEqual({ kind: 'not-installed', needsAuthorization: true })
    expect(app.installs).toEqual([])

    // 装 Codex 的时候把运行环境装好了：不再要授权，DeepSeek 接着装。
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    computer.nodeVersion = 'v24.22.3'
    app.installs[0].finish()
    await vi.waitFor(() => expect(app.installs.map(({ name }) => name)).toEqual(['codex', 'deepseek']))
    expect((await app.onHome()).phase).not.toBe('waiting-elevation')
    expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'running' })
    await app.quit()
  })

  it('goes on from the tools page when the home page waits for permission, and the home page follows', async () => {
    const computer = createComputer()
    computer.nodeVersion = null
    const app = openApp(computer)
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'waiting-elevation' }))
    await app.detected()
    await app.agents.service.install({ toolIds: ['deepseek'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'running' })
    expect(await app.onHome()).toMatchObject({ providerId: 'dsh', phase: 'installing-runtime' })
    app.installs[0].finish()
    await vi.waitFor(async () => expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'installed' }))
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'ready' }))
    await app.quit()
  })

  it('says checking on both pages while the home page has not started installing yet', async () => {
    const computer = createComputer()
    const app = openApp(computer)
    await app.detected()
    let answer!: () => void
    computer.inspecting = new Promise<void>((resolve) => { answer = resolve })
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ providerId: 'dsh', phase: 'checking' }))
    expect(await app.onAgents('deepseek')).toEqual({ kind: 'checking' })
    expect(await app.onAgents('codex')).toEqual({ kind: 'not-installed' })
    answer()
    await vi.waitFor(async () => expect(await app.onAgents('deepseek')).toMatchObject({ kind: 'running' }))
    await app.quit()
  })

  // 清单第 4 条：DeepSeek 在装时点 Codex 的「安装」，排着队退出，再打开就没了。
  it('still knows about an install that was only waiting, and does not start it by itself', async () => {
    const computer = createComputer()
    const first = openApp(computer)
    await first.onHome()
    await first.detected()
    await vi.waitFor(() => expect(first.installs).toHaveLength(1))
    await first.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(async () => expect(await first.onAgents('codex')).toMatchObject({ kind: 'waiting' }))
    await first.quit()

    const second = openApp(computer)
    await second.onHome()
    await second.detected()
    expect(await second.onAgents('codex')).toEqual({ kind: 'not-installed', interrupted: true })
    expect(await second.onAgents('claude')).toEqual({ kind: 'not-installed' })
    // DeepSeek 是星芒自己装的，照旧接着装；Codex 是客户点的，等他再点。
    await vi.waitFor(() => expect(second.installs.map(({ name }) => name)).toEqual(['deepseek']))
    second.installs[0].finish()
    await vi.waitFor(async () => expect(await second.onAgents('deepseek')).toMatchObject({ kind: 'installed' }))
    expect(second.installs).toHaveLength(1)
    const state = await second.home.service.getState()
    expect(state.ok && state.data.otherInstalls).toMatchObject([{ providerId: 'codex', phase: 'idle', interrupted: true }])

    await second.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(second.installs.map(({ name }) => name)).toEqual(['deepseek', 'codex']))
    second.installs[1].target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent: 12 })
    expect(await second.onAgents('codex')).toMatchObject({ kind: 'running', step: 'download', percent: 12 })
    await second.quit()
  })

  it('does not install a tool chosen on the home page by itself after an interrupted install', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const first = openApp(computer)
    await first.onHome()
    await first.home.service.retryDefaultToolInstall({ providerId: 'claude' })
    await vi.waitFor(() => expect(first.installs.map(({ name }) => name)).toEqual(['claude']))
    await first.quit()
    // 这个版本第一次打开的当天，选过的本来会自动接着装。
    computer.openedBefore = false
    const second = openApp(computer)
    expect(await second.onHome()).toMatchObject({ providerId: 'claude', phase: 'idle', interrupted: true })
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(second.installs).toEqual([])
    await second.home.service.retryDefaultToolInstall()
    await vi.waitFor(() => expect(second.installs.map(({ name }) => name)).toEqual(['claude']))
    await second.quit()
  })

  it('follows on the home page what was started on the tools page, and goes back to the button when that is cancelled', async () => {
    const computer = createComputer()
    computer.chosen = 'claude'
    computer.openedBefore = true
    const app = openApp(computer)
    expect(await app.onHome()).toMatchObject({ providerId: 'claude', phase: 'idle' })
    await app.detected()
    await app.agents.service.install({ toolIds: ['deepseek'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    let state = await app.home.service.getState()
    expect(state.ok && state.data.otherInstalls).toMatchObject([{ providerId: 'dsh', phase: 'installing-runtime' }])

    // 首页这时选了它、点了安装：跟着看，不再装第二份。
    expect(await app.home.service.retryDefaultToolInstall({ providerId: 'dsh' })).toMatchObject({ ok: true, data: { phase: 'installing-runtime' } })
    expect(app.installs).toHaveLength(1)
    await app.agents.service.cancelInstall({ toolId: 'deepseek' })
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ providerId: 'dsh', phase: 'idle' }))
    state = await app.home.service.getState()
    expect(state.ok && state.data.defaultTool.showInstallAction).toBe(true)
    await app.quit()
  })

  // 在「AI 智能体」断网没装成，回首页装好了，那一页还写着「网络连接失败」和「重试」。
  it('drops the failure on the tools page once the home page has installed the same tool', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.installs[0].fail(new Error('fetch failed: ECONNRESET'))
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'failed', reason: 'network' }))

    const seen: string[] = []
    const unsubscribe = app.agents.service.subscribe((event) => {
      if (event.type === 'snapshot-changed') seen.push(event.snapshot.tools.find(({ id }) => id === 'codex')!.status.kind)
    })
    await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(2))
    app.installs[1].finish()
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ providerId: 'codex', phase: 'ready' }))
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'installed' }))
    // 从装的那一刻起只有「正在装」和「已安装」，中间不闪旧的失败。
    expect(seen.slice(seen.indexOf('running')).filter((kind) => kind !== 'running')).toEqual(['installed'])
    unsubscribe()
    await app.quit()
  })

  it.each([
    ['codex', 'codex', 'Codex CLI'],
    ['claude', 'claude', 'Claude Code'],
    ['deepseek', 'dsh', 'DeepSeek'],
  ] as const)('rechecks permission on every home retry of a failed %s card before starting one installer', async (id, providerId, name) => {
    const computer = createComputer()
    computer.openedBefore = true
    computer.chosen = 'codex'
    const app = openApp(computer)
    try {
      await app.onHome()
      await app.detected()
      await app.agents.service.install({ toolIds: [id] })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      app.installs[0].fail(new Error('EINTEGRITY'))
      await vi.waitFor(async () => expect(await app.onAgents(id)).toMatchObject({ kind: 'failed', reason: 'integrity-or-trust' }))

      async function refused(message: string) {
        await app.home.service.retryDefaultToolInstall({ providerId })
        await vi.waitFor(async () => expect(app.installs.length > 1 || (await app.onHome()).phase === 'failed').toBe(true))
        expect(app.installs).toHaveLength(1)
        expect(await app.onHome()).toMatchObject({ providerId, phase: 'failed', customerMessage: message })
        expect(await app.onAgents(id)).toMatchObject({ kind: 'failed', detail: message })
      }
      if (id !== 'deepseek') {
        app.remoteFeatures.update([`install:${id}`])
        await refused(toolInstallOffMessage(name))
        expect(app.assertCanInstall).not.toHaveBeenCalled()
        app.remoteFeatures.update([])
      }
      for (const gate of ['login', 'recharge'] as const) {
        const denial = new InstallAccountGateError(gate)
        app.assertCanInstall.mockRejectedValueOnce(denial)
        await refused(denial.message)
      }
      await app.home.service.retryDefaultToolInstall({ providerId })
      await vi.waitFor(() => expect(app.installs.map(item => item.name)).toEqual([id, id]))
      expect(app.assertCanInstall).toHaveBeenCalledTimes(3)
      app.installs[1].finish()
      await vi.waitFor(async () => expect((await app.onHome()).phase).toBe('ready'))
      await vi.waitFor(async () => expect((await app.onAgents(id))?.kind).toBe('installed'))
      expect(app.installs).toHaveLength(2)
    } finally {
      await app.quit()
    }
  })

  it.each(['cancel', 'disabled'] as const)('ignores a late account check after the retry is stopped (%s)', async (stop) => {
    const computer = createComputer()
    computer.openedBefore = true
    computer.chosen = 'codex'
    const app = openApp(computer)
    let allow!: () => void
    const checking = new Promise<void>((resolve) => { allow = resolve })
    app.assertCanInstall.mockReturnValueOnce(checking)
    try {
      await app.onHome()
      await app.detected()
      await app.home.service.retryDefaultToolInstall()
      await vi.waitFor(() => expect(app.assertCanInstall).toHaveBeenCalledTimes(1))
      expect(await app.home.service.retryDefaultToolInstall()).toMatchObject({ ok: false, error: { code: 'INSTALL_ALREADY_RUNNING' } })
      expect(app.installs).toHaveLength(0)
      if (stop === 'cancel') {
        expect(await app.agents.service.cancelInstall({ toolId: 'codex' })).toMatchObject({ ok: true })
        await vi.waitFor(async () => expect((await app.onHome()).phase).toBe('idle'))
        expect(app.systemService.cancelCliInstall).not.toHaveBeenCalled()
      } else {
        app.remoteFeatures.update(['install:codex'])
      }
      allow()
      await checking
      if (stop === 'disabled') {
        await vi.waitFor(async () => expect((await app.onHome()).phase).toBe('failed'))
        expect((await app.onHome()).customerMessage).toBe(toolInstallOffMessage('Codex CLI'))
      }
      expect(app.installs).toHaveLength(0)
      await app.agents.service.recheck()
      app.remoteFeatures.update([])
      await app.home.service.retryDefaultToolInstall()
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      app.installs[0].finish()
      await vi.waitFor(async () => expect((await app.onHome()).phase).toBe('ready'))
      expect(app.installs).toHaveLength(1)
    } finally {
      allow()
      await app.quit()
    }
  })

  it.each(['ECONNRESET', 'ETIMEDOUT'])('replaces a damaged download with the latest home retry failure on both pages (%s)', async (cause) => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    try {
      await app.onHome()
      await app.detected()
      await app.agents.service.install({ toolIds: ['codex'] })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      app.installs[0].fail(new Error('EINTEGRITY'))
      await vi.waitFor(async () => expect(await app.onHomeOther('codex')).toMatchObject({ failureKind: 'integrity-or-trust', retryPage: 'agents' }))
      await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(() => expect(app.installs).toHaveLength(2))
      app.installs[1].target.send('cli:install-progress', { provider: 'codex', stage: 'download' })
      app.installs[1].fail(new Error(cause))
      await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'failed', failureKind: 'network' }))
      const card = await app.onAgents('codex')
      expect(card).toMatchObject({ kind: 'failed', reason: 'network', detail: (await app.onHome()).customerMessage })
      if (cause === 'ETIMEDOUT') expect(card).toHaveProperty('networkTimeout', true)
      else expect(card).not.toHaveProperty('networkTimeout')
      expect(await app.onHome()).not.toHaveProperty('retryPage')
      expect((await app.onHome()).problemCode).toBeTruthy()
      expect(app.installs).toHaveLength(2)
    } finally {
      await app.quit()
    }
  })

  it('replaces a failed card even when the new retry stops at the disk check', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    const read = vi.spyOn(disk, 'readDiskSpace').mockResolvedValue({
      measuredPath: 'C:\\private\\temp', availableBytes: 512 * 1024 ** 2, totalBytes: 10 * 1024 ** 3, deviceId: 1,
    })
    try {
      await app.onHome()
      await app.detected()
      await app.agents.service.install({ toolIds: ['codex'] })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      app.installs[0].fail(new Error('EINTEGRITY'))
      await vi.waitFor(async () => expect((await app.onHomeOther('codex'))?.failureKind).toBe('integrity-or-trust'))
      await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
      await vi.waitFor(async () => expect((await app.onHome()).failureKind).toBe('disk-space'))
      expect(await app.onAgents('codex')).toMatchObject({ kind: 'failed', reason: 'disk-space', diskSpace: (await app.onHome()).diskSpace })
      expect(app.installs).toHaveLength(1)
    } finally {
      read.mockRestore()
      await app.quit()
    }
  })

  it('keeps the failure on the tools page while the home page could not install it either', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.installs[0].fail(new Error('fetch failed: ECONNRESET'))
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'failed' }))
    await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(2))
    app.installs[1].fail(new Error('fetch failed: ECONNRESET'))
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'failed', failureKind: 'network' }))
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'failed' }))
    await app.quit()
  })

  it('ignores a late missing Claude result from cancellation after the retry finished on the tools page', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    computer.chosen = 'claude'
    computer.openedBefore = true
    const app = openApp(computer)
    try {
      expect(await app.onHome()).toMatchObject({ providerId: 'claude', phase: 'idle' })
      await app.detected()
      const agents = app.agents.service
      await agents.install({ toolIds: ['claude'] })
      await vi.waitFor(() => expect(app.installs).toHaveLength(1))
      app.installs[0].target.send('cli:install-progress', { provider: 'claude', stage: 'download' })

      // 取消时查到的确实是「未安装」，但这次读取比下一次安装还慢。
      const missing = await app.listProviders()
      let release!: () => void
      app.listProviders.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(missing) }))
      expect(await agents.cancelInstall({ toolId: 'claude' })).toMatchObject({ ok: true })
      app.installs[0].fail(new Error('安装已取消'))
      await vi.waitFor(async () => expect((await app.onAgents('claude'))?.kind).toBe('not-installed'))
      expect(release).toBeDefined()
      await agents.install({ toolIds: ['claude'] })
      await vi.waitFor(() => expect(app.installs).toHaveLength(2))
      app.installs[1].finish()
      await vi.waitFor(async () => expect((await app.onAgents('claude'))?.kind).toBe('installed'))
      await vi.waitFor(async () => expect((await app.onHome()).phase).toBe('ready'))

      release()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await app.onHome()).toMatchObject({ providerId: 'claude', phase: 'ready' })
      expect((await app.onAgents('claude'))?.kind).toBe('installed')
      expect(app.installs).toHaveLength(2)
    } finally {
      await app.quit()
    }
  })

  it('drops the failure on the home page once the tools page has installed the same tool', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.installs[0].fail(new Error('fetch failed: ECONNRESET'))
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ phase: 'failed', failureKind: 'network' }))
    await app.agents.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(2))
    app.installs[1].finish()
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'installed' }))
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ providerId: 'codex', phase: 'ready', failureKind: null }))
    expect(app.told()).toEqual(['Codex 未能安装', 'Codex 已安装'])
    await app.quit()
  })

  // 「AI 智能体」装完，先闪一下「安装」才变成「开始使用」。
  it.each(['agents', 'home'] as const)('goes straight from installing to installed on the tools page when the %s page installed it', async (page) => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    computer.scanMs = 30
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    const seen = app.watchAgents('codex')
    if (page === 'agents') await app.agents.service.install({ toolIds: ['codex'] })
    else await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.installs[0].target.send('cli:install-progress', { provider: 'codex', stage: 'download' })
    const looked = computer.scans
    app.installs[0].finish()
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'installed' }))
    // 慢的电脑上看一遍要好几秒，看两遍客户就多等一倍。
    expect(computer.scans - looked).toBe(1)
    // 首页要先核对磁盘和授权，那一会儿这一页也写「正在检测」。
    expect(seen.filter((kind) => kind !== 'waiting')).toEqual([...(page === 'home' ? ['checking'] : []), 'running', 'installed'])
    // 两页都看着同一次安装，桌面通知只说一遍。
    expect(app.told()).toEqual(['Codex 已安装'])
    await app.quit()
  })

  // 首页那边已经写「已就绪」，这一页还在看装没装上：那几秒没有东西可以取消了。
  it.each(['agents', 'home'] as const)('offers no cancel on the tools page once the %s page is done installing', async (page) => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    let showResult!: () => void
    computer.scanning = new Promise((resolve) => { showResult = resolve })
    if (page === 'agents') await app.agents.service.install({ toolIds: ['codex'] })
    else await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.installs[0].target.send('cli:install-progress', { provider: 'codex', stage: 'install' })
    expect(await app.onAgents('codex')).toMatchObject({ kind: 'running', step: 'install', cancellable: true })
    app.installs[0].finish()
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'running', step: 'install', cancellable: false }))
    expect(await app.agents.service.cancelInstall({ toolId: 'codex' })).toMatchObject({
      ok: false, error: { code: 'NOT_CANCELLABLE', customerMessage: '安装即将完成，无法取消。' },
    })
    showResult()
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toMatchObject({ kind: 'installed' }))
    await app.quit()
  })

  it('says a home install stopped right away on the tools page, without waiting for another look at the computer', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    let showResult!: () => void
    computer.scanning = new Promise((resolve) => { showResult = resolve })
    await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    // 这时又看了一遍，还没有结果。
    await app.agents.service.recheck()
    expect(await app.agents.service.cancelInstall({ toolId: 'codex' })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toEqual({ kind: 'not-installed' }))
    showResult()
    await app.quit()
  })

  // 首页装的快装完了，在这一页点「取消」：停不下来就照实说，不能回「好的」。
  it('says so on the tools page when an install from the home page can no longer be stopped', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    app.installs[0].target.send('cli:install-progress', { provider: 'codex', stage: 'install' })
    app.systemService.cancelCliInstall.mockReturnValueOnce({ cancelled: false, reason: '正在写入程序文件，无法取消。' })
    expect(await app.agents.service.cancelInstall({ toolId: 'codex' })).toMatchObject({
      ok: false, error: { code: 'NOT_CANCELLABLE', customerMessage: '正在写入程序文件，无法取消。' },
    })
    expect(await app.onHome()).toMatchObject({ providerId: 'codex', phase: 'installing-tool', step: 'install' })
    app.installs[0].finish()
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ providerId: 'codex', phase: 'ready' }))
    await app.quit()
  })

  it('stops a command line install from the home page when the tools page cancels it in time', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    expect(await app.agents.service.cancelInstall({ toolId: 'codex' })).toEqual({ ok: true, data: { accepted: true } })
    await vi.waitFor(async () => expect(await app.onHome()).toMatchObject({ providerId: 'codex', phase: 'idle', failureKind: null }))
    await vi.waitFor(async () => expect(await app.onAgents('codex')).toEqual({ kind: 'not-installed' }))
    expect(app.observeOperation).not.toHaveBeenCalled()
    await app.quit()
  })

  it.each(['home', 'agents'])('waits for a manual install after DeepSeek was cancelled and reopened (%s)', async page => {
    const computer = createComputer()
    const first = openApp(computer)
    if (page === 'home') await first.onHome()
    await first.detected()
    if (page === 'agents') await first.agents.service.install({ toolIds: ['deepseek'] })
    await vi.waitFor(() => expect(first.installs.map(({ name }) => name)).toEqual(['deepseek']))
    first.installs[0].target.send('harness:install-progress', { phase: 'downloading' })
    expect(await first.agents.service.cancelInstall({ toolId: 'deepseek' })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await first.onAgents('deepseek')).toEqual({ kind: 'not-installed' }))
    if (page === 'home') expect(await first.onHome()).toMatchObject({ phase: 'idle' })
    await first.quit()

    const again = openApp(computer)
    try {
      const result = await again.home.service.getState()
      expect(result.ok && result.data.defaultTool).toMatchObject({
        effectiveProviderId: 'dsh', autoInstallAllowed: false, showInstallAction: true,
      })
      await again.detected()
      expect(again.installs).toEqual([])
      expect((await again.onHome()).interrupted).toBeUndefined()
      expect(await again.onAgents('deepseek')).toEqual({ kind: 'not-installed' })
      expect(computer.chosen).toBeNull()
      await again.home.service.retryDefaultToolInstall()
      await vi.waitFor(() => expect(again.installs.map(({ name }) => name)).toEqual(['deepseek']))
    } finally {
      await again.quit()
    }

    // Quitting during an explicitly started install is still an interruption.
    const next = openApp(computer)
    try {
      await next.onHome()
      await vi.waitFor(() => expect(next.installs.map(({ name }) => name)).toEqual(['deepseek']))
    } finally {
      await next.quit()
    }
  })

  it('lets the tools page cancel an install the home page started', async () => {
    const app = openApp(createComputer())
    await app.onHome()
    await app.detected()
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    expect(await app.agents.service.cancelInstall({ toolId: 'deepseek' })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await app.onAgents('deepseek')).toEqual({ kind: 'not-installed' }))
    expect(await app.onHome()).toMatchObject({ phase: 'idle', failureKind: null })
    await app.quit()
  })

  // 点「重启并安装」，在 Windows 授权框点了「否」：星芒还开着，两页却不再同步。
  it('keeps both pages in step after a restart for an update was called off', async () => {
    const computer = createComputer()
    computer.installed.add('deepseek')
    computer.openedBefore = true
    const app = openApp(computer)
    await app.onHome()
    await app.detected()
    await app.agents.service.install({ toolIds: ['claude'] })
    await vi.waitFor(() => expect(app.installs).toHaveLength(1))
    await Promise.all([app.home.prepareToQuit?.(), app.agents.prepareToQuit?.()])
    // 等着重启的那一会儿正好装完了。
    app.installs[0].finish()
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    app.home.quitAborted?.()
    app.agents.quitAborted?.()

    const told = new Set<string | undefined>()
    app.agents.service.subscribe((event) => {
      if (event.type === 'snapshot-changed') told.add(event.snapshot.tools.find(({ id }) => id === 'codex')?.status.kind)
    })
    await app.home.service.retryDefaultToolInstall({ providerId: 'codex' })
    await vi.waitFor(() => expect(app.installs).toHaveLength(2))
    app.installs[1].target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent: 30 })
    await vi.waitFor(() => expect([...told]).toContain('running'))
    await app.quit()

    // 装到一半退出，也照旧记得；等着重启时就装完的不算。
    const next = openApp(computer)
    await next.onHome()
    await vi.waitFor(async () => expect(await next.onAgents('claude')).toMatchObject({ kind: 'installed' }))
    expect(await next.onAgents('codex')).toEqual({ kind: 'not-installed', interrupted: true })
    await next.quit()
  })
})
