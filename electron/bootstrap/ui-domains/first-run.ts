import path from 'node:path'
import { dialog, shell } from 'electron'
import { cliCatalog } from '../../catalog'
import { createFirstRunArtifacts } from '../../first-run/artifacts'
import type { FirstRunProvider } from '../../first-run/default-tool'
import { createFirstRunDispatcher, type FirstRunChatPort, type FirstRunToolReadiness } from '../../first-run/dispatch'
import { createFirstRunService, type FirstRunSharedInstalls } from '../../first-run/first-run-service'
import { createCliInstaller, createHarnessInstaller, type FirstRunInstaller } from '../../first-run/installers'
import { createFirstRunMetrics } from '../../first-run/metrics'
import { createFirstRunUnsentStore } from '../../first-run/unsent-store'
import { createUpgradeNotice } from '../../first-run/upgrade-notice'
import { readHarnessDiskSpace } from '../../harness-install'
import { toolInstallOffMessage } from '../../remote-features'
import type { ToolInstallBoard } from '../../tool-install-board'
import type { AgentToolId } from '../../ui-bridge/core/agents-contract'
import type { ChatDraft } from '../../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import type { NativeChatService } from '../../native-chat/service'
import type { FirstRunDomainService } from '../../ui-bridge/core/first-run-contract'
import { createInstallFailureObserver } from '../../usage-stats'
import { resolveSharedElevatedInstallPrompt } from '../elevated-install-prompt'
import { buildInstallNotice } from '../install-notice'
import { closeToolInstalls, readInstallDiskSpace, resolveToolInstalls } from '../tool-installs'
import type { UiAccountTicket, UiDomainEnvironment, UiDomainRuntime } from './types'

/** 从对话服务和工具密钥那两边借的几样，由 createRegisteredFirstRunRuntime 接好。 */
export interface FirstRunPorts {
  /** 首页对话服务。这里只借它新建对话和发送，不另起一份。 */
  readonly chat: FirstRunChatPort & {
    listProviders(lease: UiAccountLease): Promise<readonly FirstRunProvider[]>
    /** 客户自己选过的默认工具，和最新一条对话用的那一家。没有就是 null。 */
    getProviderHistory(lease: UiAccountLease): Promise<{ readonly chosen: string | null; readonly newest: string | null }>
    /** 换账号以后恢复好了没有：从 `quiesce()` 一开始就算没好，到 `accountSwitched()` 做完才算好，没换成的那次也一样。平时立刻回。 */
    whenReady(): Promise<void>
    saveDefaultProvider(lease: UiAccountLease, providerId: string): Promise<void>
  }
  /** 等这一家的密钥写好。 */
  readonly whenToolReady: (providerId: string) => Promise<FirstRunToolReadiness>
  /** 别处装好、卸掉了工具，或者换了默认。 */
  readonly subscribeToolsChanged: (listener: () => void) => () => void
}

/** 首页和「AI 智能体」对同一个工具用的编号。 */
const installToolIds: ReadonlyMap<string, AgentToolId> = new Map([['dsh', 'deepseek'], ['codex', 'codex'], ['claude', 'claude']])

function createSharedInstalls(board: ToolInstallBoard): FirstRunSharedInstalls {
  function find<T>(providerId: string, read: (id: AgentToolId) => T): T | undefined {
    const id = installToolIds.get(providerId)
    return id && read(id)
  }
  let telling = false
  return {
    current: (providerId) => find(providerId, board.current) ?? null,
    interrupted: (providerId) => find(providerId, board.interrupted) ?? false,
    failure: (providerId) => find(providerId, (id) => {
      const home = board.failure(id, 'home')
      return home ? { ...home, fromHome: true } : board.failure(id, 'agents')
    }) ?? null,
    deepSeekCancelled: board.deepSeekCancelled,
    forget: (providerId) => { find(providerId, board.forget) },
    start: (providerId, cancel) => find(providerId, (id) => board.start(id, 'home', cancel)) ?? null,
    failPreparation: (providerId, failure) => { find(providerId, (id) => board.failPreparation(id, failure)) },
    prepare(providerId, state) {
      // 首页自己说的，不用再告诉首页一遍。
      telling = true
      try {
        find(providerId, (id) => board.prepare(id, state))
      } finally {
        telling = false
      }
    },
    subscribe: (listener) => board.subscribe((id) => {
      if (telling) return
      for (const [providerId, toolId] of installToolIds) if (toolId === id) listener(providerId)
    }),
  }
}

export function createFirstRunRuntime(environment: UiDomainEnvironment, ports: FirstRunPorts): UiDomainRuntime<FirstRunDomainService> {
  const { systemService, runtimeLog, platform, launch } = environment
  const harness = systemService.harnessRuntime

  // 两个命令行工具、「AI 智能体」那一页合用一份：同意过就都不再问。DeepSeek 由星芒自己起，不在终端里用，不问。
  const confirmInstall = resolveSharedElevatedInstallPrompt(systemService, {
    platform,
    windowsExecutionMode: systemService.windowsExecutionMode,
    async ask(options) {
      const window = environment.mainWindow()
      return (await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))).response
    },
  })

  const installers: Readonly<Record<string, FirstRunInstaller>> = {
    dsh: createHarnessInstaller({ harness, platform }),
    codex: createToolInstaller('codex'),
    claude: createToolInstaller('claude'),
  }

  function createToolInstaller(provider: 'codex' | 'claude'): FirstRunInstaller {
    return createCliInstaller({
      provider,
      installCli: (id, target) => systemService.installCli(id, target),
      cancel: (id) => systemService.cancelCliInstall(id),
      ...(confirmInstall ? { confirmInstall } : {}),
      // 只有 Windows 上还没有 Node.js 时才会弹系统授权窗口。
      needsElevation: async () => platform === 'win32' && (await harness.inspect()).nodeVersion === null,
    })
  }

  const installs = resolveToolInstalls(environment)

  const upgradeNotice = createUpgradeNotice({
    filePath: path.join(environment.userDataDirectory, 'first-run', 'upgrade-notice.json'),
    currentVersion: launch.currentVersion,
    installedRelease: launch.installedRelease,
    links: [{ linkId: 'tool-settings', kind: 'legacy-cli-config', label: '安装配置', displayLocation: 'AI 智能体' }],
    rollbackTargetVersion: null,
    onWriteFailure: (error) => runtimeLog.exception('main', 'first_run.upgrade_notice_failed', error),
  })

  const unsent = createFirstRunUnsentStore(environment.userDataDirectory)

  const host = createFirstRunService({
    // 换账号期间的停和续由服务自己管（quiesce、transitionSettled），这里要的是当前登录本身。
    getLease: () => environment.readAccountLease(),
    listProviders: (lease) => ports.chat.listProviders(lease),
    readProfile: async (lease) => {
      const { chosen, newest } = await ports.chat.getProviderHistory(lease)
      return { customerKind: launch.hadPriorRun ? 'returning' : 'new', explicitDefaultProviderId: chosen, lastUsedProviderId: newest }
    },
    whenChatReady: () => ports.chat.whenReady(),
    whenToolReady: ports.whenToolReady,
    async retryToolSetup(providerId) {
      if (providerId === 'codex' || providerId === 'claude') await systemService.accountToolSetup?.retry(providerId)
    },
    saveExplicitDefault: (lease, providerId) => ports.chat.saveDefaultProvider(lease, providerId),
    installs: createSharedInstalls(installs),
    installerFor: (providerId) => (Object.hasOwn(installers, providerId) ? installers[providerId] : null),
    async assertInstallAllowed(providerId, signal) {
      // 和「AI 智能体」用同一份开关和账号检查。DeepSeek 没有独立的安装开关。
      const checkSwitch = () => providerId === 'codex' || providerId === 'claude'
        ? environment.remoteFeatures.assertOn(`install:${providerId}`, toolInstallOffMessage(cliCatalog[providerId].name))
        : undefined
      await checkSwitch()
      signal.throwIfAborted()
      await environment.hostOptions.installAccountCheck?.assertCanInstall(signal)
      // 等账号站回复期间可能收到了新的停用通知。
      signal.throwIfAborted()
      await checkSwitch()
    },
    readInstallDiskSpace: (providerId) => providerId === 'dsh'
      ? readHarnessDiskSpace({ userDataDirectory: environment.userDataDirectory, windowsExecutionMode: systemService.windowsExecutionMode ?? 'trusted-only' })
      : readInstallDiskSpace(environment.userDataDirectory),
    dispatch: createFirstRunDispatcher({
      chat: ports.chat,
      // 第一版不收附件，界面上也没有上传入口；带了就不发，不能少带一个还照样扣钱。
      resolveAttachments: (ids) => (ids.length === 0 ? [] : null),
      whenToolReady: ports.whenToolReady,
    }),
    onInstallFinished: (finished) => { environment.notifyWhenAway(buildInstallNotice(finished)) },
    onInstallFailure: createInstallFailureObserver(environment.hostOptions.observeOperation),
    upgradeNotice,
    unsent,
    artifacts: createFirstRunArtifacts({
      async openPath(filePath) {
        await environment.externalShell.openPath(filePath).catch(() => { throw new Error('系统没有打开这个文件') })
      },
      showItemInFolder: (filePath) => shell.showItemInFolder(filePath),
    }),
    metrics: createFirstRunMetrics({
      now: () => performance.now(),
      log: (event, message, detail) => runtimeLog.log('info', 'main', event, message, detail),
    }),
    log: (level, event, message, detail) => runtimeLog.log(level, 'main', event, message, detail),
  })

  function refreshTools(): void {
    void host.onToolsChanged().catch((error: unknown) => runtimeLog.exception('main', 'first_run.refresh_failed', error))
  }

  // 余额读通只说明能再问一次。等对话服务真的读到了这一家，才让首次引导照原规则决定装不装。
  let recovering: UiAccountTicket | undefined
  async function checkRecovery(reached: readonly string[]): Promise<void> {
    const account = environment.captureAccount()
    if (!account) return
    const { sessionRevision } = account.lease
    const result = await host.service.getState()
    if (!result.ok || !account.isCurrent() || account.lease.sessionRevision !== sessionRevision || recovering?.isCurrent()) return
    const { phase, actionHint, providerId } = result.data.installState
    if (phase !== 'idle' || actionHint !== 'retry' || !providerId || !reached.includes(providerId)) return
    recovering = account
    try {
      await host.onToolsChanged()
    } finally {
      if (recovering === account) recovering = undefined
    }
  }

  const unsubscribe = ports.subscribeToolsChanged(refreshTools)

  return {
    service: host.service,
    quiesce: () => host.quiesce(),
    accountChanged({ userChanged }) {
      // 安装记录是整台电脑共用的，账号拦截只对原来的登录成立。不能依赖另一页先收到换人通知。
      for (const id of installToolIds.values()) {
        const hint = installs.failure(id)?.actionHint
        if (hint && (userChanged || hint === 'sign-in')) installs.clearFailure(id)
      }
      host.onAccountChanged({ userChanged })
    },
    transitionSettled: () => host.transitionSettled(),
    online: refreshTools,
    homeProviders(reached) {
      void checkRecovery(reached).catch((error: unknown) => runtimeLog.exception('main', 'first_run.refresh_failed', error))
    },
    // 正在装的由安装队列那一问管，这里再报就要连问两次。
    activeWork() {
      const message = host.pendingMessage()
      return message ? [{ label: '待发送消息', count: 1, mayCost: false, message }] : []
    },
    async prepareToQuit() {
      await Promise.all([upgradeNotice.whenSaved(), unsent.flush(), closeToolInstalls(installs)])
    },
    quitAborted: () => installs.reopen(),
    dispose() {
      installs.close()
      unsubscribe()
      host.dispose()
    },
  }
}

function unwrap<T>(result: UiResult<T>): T {
  if (!result.ok) throw new Error(result.error.customerMessage)
  return result.data
}

type FirstRunNativeChat = Pick<NativeChatService,
  'listProviders' | 'getProviderHistory' | 'setDefaultProvider' | 'createConversation' | 'submitTurn' | 'listDrafts' | 'saveDraft'>

/** 对话服务这边只有当前登录一份，不收登录代次：读完、存完之后还是不是同一个人，由引导服务自己核对。 */
export function createFirstRunChatPorts(chat: FirstRunNativeChat, whenReady: () => Promise<void>): FirstRunPorts['chat'] {
  /** 存不进去的不挡发送：那只是强行关掉时少一句提醒。 */
  async function changeDraft(conversationId: string, change: (draft: ChatDraft | undefined) => Omit<ChatDraft, 'conversationId'> | null): Promise<void> {
    try {
      const { owner, drafts } = unwrap(await chat.listDrafts())
      const next = change(drafts.find((draft) => draft.conversationId === conversationId))
      if (next) await chat.saveDraft({ owner, conversationId, ...next })
    } catch {
      return
    }
  }

  return {
    async listProviders() {
      return unwrap(await chat.listProviders()).providers
    },
    async getProviderHistory() {
      return unwrap(await chat.getProviderHistory())
    },
    whenReady,
    async saveDefaultProvider(_lease, providerId) {
      unwrap(await chat.setDefaultProvider({ providerId }))
    },
    createConversation: (input) => chat.createConversation(input),
    submitTurn: (input, origin) => chat.submitTurn(input, origin),
    async noteSending(conversationId, unconfirmedText) {
      await changeDraft(conversationId, (draft) => ({ text: draft?.text ?? '', extras: draft?.extras, unconfirmedText }))
    },
    async forgetSending(conversationId, sentText) {
      await changeDraft(conversationId, (draft) => draft?.unconfirmedText === sentText ? { text: draft.text, extras: draft.extras } : null)
    },
  }
}

/** 没有对话服务（经典界面），或者工具密钥那一块没接上，就不出引导。 */
export function createRegisteredFirstRunRuntime(environment: UiDomainEnvironment): UiDomainRuntime<FirstRunDomainService> | null {
  const { nativeChat, systemService, whenChatReady } = environment
  const { accountToolSetup, subscribeToolsChanged } = systemService
  if (!nativeChat || !accountToolSetup || !subscribeToolsChanged) return null
  return createFirstRunRuntime(environment, {
    chat: createFirstRunChatPorts(nativeChat, whenChatReady),
    // DeepSeek 的密钥由对话服务在发送时现取，没有写进工具配置这一步。
    whenToolReady: async (providerId) => providerId === 'codex' || providerId === 'claude'
      ? await accountToolSetup.whenReady(providerId)
      : { status: 'ready' },
    subscribeToolsChanged,
  })
}
