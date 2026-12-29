import type { IpcMainInvokeEvent } from 'electron'
import { vi } from 'vitest'
import { createAccountWorkGate } from '../../account-work-gate'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { AnyUiDomainDefinition } from '../../ui-bridge/domains/define'
import type { UiBridgeMainWindow, UiBridgeTargetFrame } from '../../ui-bridge/registrar'
import { createUiDomainsHost } from './host'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

// 单个领域走一遍真的登记、核对、换账号流程用的底子。只在测试里用。
export function createDomainFixture<TService extends object>(options: {
  readonly definition: AnyUiDomainDefinition
  readonly create: (environment: UiDomainEnvironment) => UiDomainRuntime<TService> | null
  readonly parts?: Partial<UiDomainEnvironment>
  readonly lease?: UiAccountLease | null
}) {
  const { definition } = options
  let lease: UiAccountLease | null = options.lease === undefined ? { siteId: 'xm', userId: 7, sessionRevision: 1 } : options.lease
  let switching = false
  const send = vi.fn()
  const frame: UiBridgeTargetFrame = { url: 'http://127.0.0.1:5173/index.html', detached: false, isDestroyed: () => false, send }
  const mainWindow: UiBridgeMainWindow = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, getURL: () => frame.url, mainFrame: frame },
  }
  const windowState = { focused: false }
  Object.assign(mainWindow, { isVisible: () => true, isMinimized: () => false, isFocused: () => windowState.focused })
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const accountWork = createAccountWorkGate({
    assertReady() { if (switching) throw new Error('账号正在切换，请稍后重试') },
    revision: () => lease?.sessionRevision ?? 0,
  })
  const host = createUiDomainsHost({
    userDataDirectory: '/data',
    platform: 'linux',
    accountSessionReady: Promise.resolve(),
    showMainWindow: vi.fn(),
    systemService: {} as never,
    accountClient: {} as never,
    hostOptions: {} as never,
    authorizeAccountRequest: vi.fn(),
    billing: {} as never,
    support: {} as never,
    nativeChat: null,
    resolveConversationWorkspace: undefined,
    whenChatReady: async () => undefined,
    hostedChats: () => null,
    unattendedModel: () => null,
    windowsExecution: { mode: 'same-user' },
    remoteFeatures: { isOff: () => false, assertOn: vi.fn(), subscribe: () => () => undefined },
    launch: { currentVersion: '1.0.0', hadPriorRun: false, installedRelease: { justUpdated: false, previousVersion: null, notes: null } },
    currentBusiness: (() => ({})) as never,
    notify: vi.fn(),
    notifyCustomer: vi.fn(),
    sessionFetch: vi.fn(() => { throw new Error('用例里不许联网') }) as never,
    routedRelayFetch: vi.fn(() => { throw new Error('用例里不许联网') }) as never,
    ...options.parts,
    mainWindow: () => mainWindow as never,
    runtimeLog,
    accountWork,
    readAccountLease: () => lease,
    urlPolicy: { rendererRoot: '/repo/dist-panels', devServerUrl: 'http://127.0.0.1:5173/' },
    ipcMain: { handle: (channel, handler) => { handlers.set(channel, handler) }, removeHandler: (channel) => { handlers.delete(channel) } },
    definitions: { [definition.id]: definition },
    factories: { [definition.id]: options.create },
    quiesceTimeoutMs: 20,
  })
  const trusted = { sender: mainWindow.webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  return {
    host,
    handlers,
    runtimeLog,
    windowState,
    events: () => send.mock.calls.filter(([channel]) => channel === `xingmang-ui:${definition.id}.event`).map(([, payload]) => payload as unknown),
    call: async (name: string, ...input: unknown[]) => (
      handlers.get(`xingmang-ui:${definition.id}.${name}`)!(trusted, lease?.sessionRevision ?? null, ...input) as unknown
    ),
    beginSwitch() {
      switching = true
      if (lease) lease = { ...lease, sessionRevision: lease.sessionRevision + 1 }
      host.beginQuiesce()
    },
    finishSwitch(next: UiAccountLease | null) {
      lease = next
      switching = false
      host.onAccountChanged()
      host.onTransitionSettled()
    },
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}
