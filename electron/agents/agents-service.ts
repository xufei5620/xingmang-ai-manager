// AI 智能体页在主进程这一半：看工具装没装，装、更新、卸载、打开、换账号来源和型号。
// 活都在后台做，界面关了、换页了照样做完；真正动手的都是现成的服务，排队、备份、退回也在那边。
import { antigravityLaunchFingerprint, type AntigravityDesktopLaunchResult, type AntigravityInstallResult, type AntigravitySourceSwitchResult, type AntigravityStatus } from '../antigravity-service'
import { AccountSourceRollbackError, restartHint, type AccountSourceSwitchResult, type AccountSourceTarget } from '../account-source-switch'
import type { AccountToolSetup } from '../account-tool-setup-service'
import { configRepairAttention, configRepairIssue } from '../account-tool-setup-plan'
import type { QueuedAccountWork } from '../account-work-gate'
import { raceAbort } from '../bounded-response'
import type { ActiveProviderId } from '../catalog'
import { isCliModelName, isNonInteractiveCliModel, resolveDefaultCliModel } from '../cli-model-defaults'
import { noteToolConfigWrite } from '../config-read-cache'
import { configWriteBlockerIn } from '../config-write-blocker'
import type { DiskSpaceReading } from '../disk-space'
import { externalClientProcessIds, type ActiveExternalToolId, type ExternalClientConfigResult, type ExternalClientSourceSwitchResult, type ExternalClientStatus } from '../external-client-contract'
import { resolveInstallDiskShortage } from '../first-run/install-failure'
import type { HarnessRuntimeService } from '../harness-runtime-service'
import { InstallCancelledError, isInstallCancelledError, onInstallReady, type InstallCancellationOutcome } from '../install-cancellation'
import type { AccountKeyOptions, AccountKeysPage, AppConfigSummary } from '../ipc-contract'
import { classifyNetworkFailure } from '../network-failure'
import { isMaskedApiKey, maskedApiKeyMessage, normalizePastedApiKey, pastedApiKeyFormatMessage } from '../pasted-api-key'
import { redactSecretPatterns } from '../redaction-patterns'
import { isKeyGroupRejectionMessage, modelProbeFailurePrefix, relayQuotaFailureInMessage, type RelayQuotaFailure } from '../relay-quota-failure'
import { describeRunningTools, offersCodexDesktopRestart, type RunningToolsReport } from '../running-tools'
import type { RuntimeLogStore } from '../runtime-log'
import type { CliLaunchResult, CliUninstallDetails, RendererMessageTarget, SystemSnapshot, ToolUninstallResult } from '../system-service'
import type { ToolInstallBoard, ToolInstallRun } from '../tool-install-board'
import { canVerifyRemainingCli } from '../tool-installation'
import { uiPageNames } from '../ui-page-names'
import type { UiAccountLease, UiResult, UiUnsubscribe } from '../ui-bridge/core/common'
import type { InstallFailureObserver } from '../usage-stats'
import {
  AGENT_TOOL_IDS,
  type AgentsAccepted,
  type AgentsDomainEvent,
  type AgentsDomainService,
  type AgentsErrorCode,
  type AgentsSnapshot,
  type AgentToolFailure,
  type AgentToolId,
  type AgentToolProgress,
} from '../ui-bridge/core/agents-contract'
import type { ToolSettingsReading } from './codex-settings'
import type { DeepSeekDesktop, DeepSeekDesktopChange } from './deepseek-desktop'
import { createDelegatedUninstallChecks } from './delegated-uninstall'
import { connectExternalClient, connectsAutomatically, type ExternalConnectCredential } from './external-connect'
import type { HostOperations } from './host-operations'
import { customerSentence, describeInstallFailure, keepForward, phaseChange, progressChange } from './install-progress'
import { externalLaunchFingerprint, launchAccountChoice } from './launch-account-choice'
import {
  agentTools,
  buildAgentsSnapshot,
  cliUpdateTarget,
  configProvider,
  currentSource,
  describeLocation,
  detectedStatus,
  installDirectory,
  mayUseAnotherAccount,
  replacesNativeInstall,
  usesAnotherAccount,
  type AgentOperations,
  type AgentToolFacts,
} from './tool-facts'

export interface AgentsServiceDependencies {
  readonly platform: NodeJS.Platform
  /** Mac 当前这次启动的毫秒时间戳。没开与查不清分开处理。 */
  macCodexLaunchTime(): Promise<number | 'stopped' | null>
  readSettings(provider: ActiveProviderId): ToolSettingsReading | null
  /** 保存前后和检查是否要重开共用同一次读取，原文和摘要都不交给界面。 */
  macCodexSettings(started?: number | 'stopped' | null, reading?: ToolSettingsReading | null): Promise<'current' | 'outdated' | 'unknown'>
  readonly homeDirectory: string
  readonly launchChoiceDirectory: string
  inspectExternalClient(tool: ActiveExternalToolId): Promise<ExternalClientStatus>
  /** 客户在 WorkBuddy 里自己加的型号名，读不出来就抛错。 */
  readWorkBuddyOwnModels(): Promise<readonly string[]>
  confirmAnotherAccount(toolName: string): Promise<'replace' | 'keep' | 'cancel'>
  readonly operations: Pick<HostOperations, 'run' | 'assertInstallAccount' | 'launchProject' | 'confirmNewLaunchWorkspace' | 'imageSkill'>
  resolveConversationWorkspace?(conversationId: string, providerId: 'codex' | 'claude' | 'dsh'): Promise<string | null>
  readonly deepSeekDesktop?: DeepSeekDesktop
  /** verify：排队等前面的装完以后、真交给终端以前，再核对一次文件夹还是这段对话的。 */
  openDeepSeekTerminal?(workspace: string, isCurrent: () => boolean, verify?: () => Promise<void>): Promise<void>
  readonly system: {
    scan(force: boolean): Promise<Pick<SystemSnapshot, 'clis' | 'desktopApps'>>
    /** 只读这一家的本机安装状态，不能执行 CLI、修复或写入配置。 */
    cliInstalled?(provider: ActiveProviderId): Promise<boolean>
    officialProviders(): readonly string[]
    subscribeToolsChanged?(listener: () => void): UiUnsubscribe
    readonly harness: Pick<HarnessRuntimeService, 'inspect' | 'install'>
    readonly toolSetup?: Pick<AccountToolSetup, 'whenReady' | 'retry' | 'confirmReplacement' | 'states'>
  }
  /** 装工具要用的那块盘还剩多少。空间不足时写出来，跟首页一样。 */
  readonly readInstallDiskSpace?: () => Promise<DiskSpaceReading | null>
  /** 跟首页合用的那份安装进度。不给就只认这一页自己装的。 */
  readonly installs?: ToolInstallBoard
  /** 点的那一刻是哪个账号；没登录、正在换时是 null。 */
  captureAccount(): { readonly lease: UiAccountLease; isCurrent(): boolean } | null
  beginAccountWork(): QueuedAccountWork & { release(): void }
  /** 打开工具时可能要弹系统对话框，得有主窗口。 */
  windowTarget(): RendererMessageTarget | null
  /** 星芒正以管理员身份运行时才给：命令行工具会装进普通终端用不了的位置，装之前问一句。 */
  confirmElevatedInstall?(): Promise<boolean>
  /** 正在用的那把到期了，问客户换不换。 */
  confirmExpiredKey(toolName: string): Promise<ExpiredKeyChoice>
  openDirectory(directory: string): Promise<void>
  /** 安装、更新有结果了；客户自己取消的不叫。不在这一页也要让他知道，页面上那句只有看着这一页的人看得到。 */
  onInstallFinished?(finished: InstallFinished): void
  readonly onInstallFailure?: InstallFailureObserver
  readonly runtimeLog: Pick<RuntimeLogStore, 'log' | 'exception'>
  now?(): number
}

export interface InstallFinished {
  readonly name: string
  readonly task: 'install' | 'update'
  readonly succeeded: boolean
}

export type ExpiredKeyChoice = 'replace' | 'keep' | 'cancel'

export interface AgentsService extends AgentsDomainService {
  foreground(): void
  stopUninstallChecks(): void
  accountChanged(userChanged: boolean): void
  /** 登录、切换做完以后重新看一遍；配置和官方账号都跟着人走。 */
  accountSettled(): void
  imageSkillChanged(): void
  activeCount(): number
  /** 其中换账号就跟着停的几项。 */
  accountBoundCount(): number
  dispose(): void
}

type FactPart = 'system' | 'externals' | 'antigravity' | 'harness' | 'deepSeekDesktop' | 'config' | 'imageSkillAccount'
type AgentActionResult = UiResult<AgentsAccepted, AgentsErrorCode>
type ActiveAccount = NonNullable<ReturnType<AgentsServiceDependencies['captureAccount']>>

const allParts: readonly FactPart[] = ['system', 'externals', 'antigravity', 'harness', 'deepSeekDesktop', 'config', 'imageSkillAccount']
const accountParts: readonly FactPart[] = ['externals', 'antigravity', 'config', 'imageSkillAccount']
/** 这么久没看过，再进这一页时重新看一遍。 */
const factsExpireMs = 5 * 60_000
const unreadableConfigMessage = '未能读取工具配置，请检查文件权限后重试。'
const changedSourceMessage = '工具的账号来源已变化，请重新检测后再试。'
const unverifiedSourceMessage = '未能确认工具已换成当前账号，请重新检测后再试。'

function changeKey(id: AgentToolId): string {
  return configProvider(id) ?? agentTools[id].target.kind
}

function withoutCli(system: NonNullable<AgentToolFacts['system']>, provider: ActiveProviderId, detectionFailed = false): NonNullable<AgentToolFacts['system']> {
  return {
    ...system,
    clis: {
      ...system.clis,
      [provider]: {
        installed: false, version: null, path: null, installDirectory: null, latestVersion: null, updateAvailable: false,
        ...(detectionFailed && { detectionFailed }),
        uninstall: { available: false, reason: null, manualCommand: null },
      },
    },
  }
}

function describeRemoval(id: AgentToolId, result: CliUninstallDetails): string {
  const removed = result.removedDirectory ? `已卸载「${result.removedDirectory}」中的 ${agentTools[id].name}` : '已卸载选中的这一份'
  if (result.remainingUnknown) return `${removed}，未能确认其他安装，请重新检测。`
  return result.remainingDirectory ? `${removed}，已保留另一份「${result.remainingDirectory}」。` : ''
}

const accepted: UiResult<AgentsAccepted, never> = { ok: true, data: { accepted: true } }
const unchanged: UiResult<AgentsAccepted, never> = { ok: true, data: { accepted: true, noChange: true } }

function refused(code: AgentsErrorCode, customerMessage: string, retryable = false): UiResult<never, AgentsErrorCode> {
  return { ok: false, error: { code, customerMessage, retryable } }
}

function partsFor(id: AgentToolId): readonly FactPart[] {
  switch (agentTools[id].target.kind) {
    case 'cli':
    case 'codex-desktop': return ['system', 'config']
    case 'external': return ['externals']
    case 'antigravity': return ['antigravity']
    case 'deepseek': return ['harness']
    case 'deepseek-desktop': return ['deepSeekDesktop']
  }
}

/** 中文名字后面直接接字，英文名字后面空一格。 */
function spaced(id: AgentToolId): string {
  const { name } = agentTools[id]
  return /[a-z\d]$/i.test(name) ? `${name} ` : name
}

function modelsFor(provider: ActiveProviderId, models: readonly string[]): string[] {
  const usable = models.filter((model) => !isNonInteractiveCliModel(model))
  if (provider === 'claude') return usable.filter((model) => /claude/i.test(model))
  if (provider === 'grok') return usable.filter((model) => /grok/i.test(model))
  return usable.filter((model) => !/claude|grok|gemini/i.test(model))
}

/** 余额不足、额度用完、真的失效，客户要做的事不一样。额度用到 0 时服务端回的话跟失效一字不差，所以最后一句也提到它。 */
const ownKeyRefusals: Readonly<Record<RelayQuotaFailure, string>> = {
  balance: '该 API Key 所属账号余额不足，请充值后重试。',
  keyLimit: '该 API Key 的额度已用完，请调高额度或更换。',
  keyInvalid: 'API Key 无效、已停用或额度已用完，请核对后重新填写。',
}

/** 只用本地写入步骤确定的结论。错误原文可能夹着路径、错误码，或长过普通提示的上限。 */
function configFailureHint(text: string): string | null {
  const restored = text.endsWith('已恢复到切换前的配置。')
  if (/自动恢复也(?:没有|未)完成/.test(text)) return `自动恢复未完成，请在${uiPageNames().backups}中恢复切换前的备份。`
  if (!restored && text.includes('部分文件无法自动回滚')) return '自动恢复未完成，请联系客服从备份恢复配置。'
  if (!restored && text.includes('配置已写入，但临时文件无法安全清理')) return '配置已写入，但临时文件未能清理，请联系客服。'
  const unchanged = text.includes('配置未改动')
  const outcome = restored ? '已恢复到切换前的配置。' : unchanged ? '配置未改动。' : ''
  switch (configWriteBlockerIn(text)) {
    case 'readOnly': return `${outcome}配置文件是只读的，请先取消只读属性再试。`
    case 'adminOwned': return `${outcome}设置文件夹归电脑管理员所有，请联系管理员或客服。`
  }
  if (text.startsWith('切换前的备份未完成')) return '切换前的备份未完成，配置未改动。'
  return null
}

function describeChangeFailure(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message : String(error ?? '')
  const hint = configFailureHint(text)
  if (hint) return hint
  const outcome = text.endsWith('已恢复到切换前的配置。') ? '已恢复到切换前的配置。'
    : text.endsWith('原配置未改动。') ? '原配置未改动。' : ''
  return customerSentence(text, fallback + outcome)
}

/** 服务器的回话可能带着密钥，或者一段打码的；凡是带着的整句不要。 */
export function describeOwnKeyFailure(error: unknown, apiKey: string): string {
  const fallback = '未能确认密钥是否已保存，请重新检测。'
  const text = error instanceof Error ? error.message : ''
  if (!text.startsWith(modelProbeFailurePrefix)) {
    const hint = configFailureHint(text)
    if (hint) return hint
  }
  if (isKeyGroupRejectionMessage(text)) return '该 API Key 所在的分组不可用，请更换后重试。'
  const refusal = relayQuotaFailureInMessage(text)
  if (refusal) return ownKeyRefusals[refusal]
  if (classifyNetworkFailure(error)) return '网络连接失败，API Key 未保存，请稍后重试。'
  if (text.includes(apiKey) || redactSecretPatterns(text) !== text || text.startsWith(modelProbeFailurePrefix)) return fallback
  return customerSentence(error, fallback)
}

const quitMacCodex = '请在 Codex 窗口中按 ⌘Q 完全退出，再点「打开原版」让新设置生效。'
const macRestartHint = `如果 Codex 桌面端还开着，${quitMacCodex}`

interface LaunchSuccess {
  message: string
  warning?: true
}

interface LaunchAccountDecision {
  hint: string
  keptFingerprint?: string
  choice?: 'keep' | 'replace'
}

type ChangeResult = Pick<AccountSourceSwitchResult, 'message' | 'runningTools'> & {
  target?: AccountSourceTarget
  verified?: boolean
  restartRequired?: boolean
  modelNotice?: string
}

function sourceMessage(provider: ActiveProviderId, target: AccountSourceTarget, result: AccountSourceSwitchResult): ChangeResult {
  // 经典版把两段放在一起。只拆掉同一份检测结果生成的完整后缀，官方登录指引照留。
  const { message, runningTools, verified } = result
  const suffix = runningTools ? describeRunningTools(runningTools, target) : restartHint(provider)
  if (!suffix || !message.endsWith(suffix)) return { message, runningTools, verified }
  return { message: message.slice(0, -suffix.length), runningTools, verified, target }
}

export function createAgentsService(deps: AgentsServiceDependencies): AgentsService {
  const now = deps.now ?? Date.now
  const listeners = new Set<(event: AgentsDomainEvent) => void>()
  const tasks = new Map<AgentToolId, AgentToolProgress | AgentToolFailure>()
  const aborts = new Map<AgentToolId, AbortController>()
  const sharedRuns = new Map<AgentToolId, ToolInstallRun>()
  /** 首页在装的，和刚装完、这一页还没看清楚装没装上的。 */
  const installingAtHome = new Map<AgentToolId, AgentToolProgress>()
  const opening = new Map<AgentToolId, { sessionRevision: number; conversationId?: string }>()
  const changing = new Map<string, 'account' | 'settings'>()
  let elevatedInstallAccepted = false
  let askingElevatedInstall: { readonly toolIds: readonly AgentToolId[]; readonly sessionRevision: number } | undefined
  /** 到期以后客户选了「直接打开」的，这次登录里不再问。 */
  const keptExpiredKeys = new Set<ActiveProviderId>()
  const needsRestart = new Set<AgentToolId>()
  let awaitingMacCodexExit = false
  let pendingClaudeProcesses: readonly number[] | undefined

  function checkClaudeRestart(status: ExternalClientStatus) {
    if (!needsRestart.has('claude-desktop') || status.tool !== 'claudeDesktop' || status.cachedAt || status.detectionError || !status.installed) return
    const current = status[externalClientProcessIds]
    // 进程只换了一部分、没读全，或根本不知道写完时开着哪些，都不能认定已经完全退出过。
    if (status.running && (!pendingClaudeProcesses?.length || !current?.length || current.some(id => pendingClaudeProcesses?.includes(id)))) return
    needsRestart.delete('claude-desktop')
    pendingClaudeProcesses = undefined
  }
  const connectAfterLogin = new Set<ExternalClientStatus['tool']>()
  const connectAttempts = new Set<string>()
  let workBuddyUnverified = false
  let facts: AgentToolFacts = { officialProviders: [] }
  let switchingImageSkill = false
  let desktopScan: ReturnType<DeepSeekDesktop['inspect']> | undefined
  let refreshedAt: number | null = null
  /** 正在看的那一遍，和排在它后面、还没开始的那一遍。 */
  let looking: Promise<void> = Promise.resolve()
  let nextLook: { readonly parts: Set<FactPart>; force: boolean; done: Promise<void> } | null = null
  /** 最近一次装好、卸掉、改了配置以后才开始看的那一遍。 */
  let lookSinceChange: Promise<void> | null = null
  let lastPublished = ''
  let disposed = false
  // 检测串行执行。交给另窗时启动的检测可能晚回来，不能拿它覆盖后来已确认卸掉的那一家。
  const removedDuringScan = new Set<ActiveProviderId>()
  // 卸载后只看见命令入口，不代表还有第二份程序。普通扫描也不能把它改回「已安装」。
  const unverifiedAfterRemoval = new Set<ActiveProviderId>()
  const delegated = createDelegatedUninstallChecks(deps.system.cliInstalled, (provider) => {
    removedDuringScan.add(provider)
    if (facts.system) facts = { ...facts, system: withoutCli(facts.system, provider) }
    publishChange()
  }, now, (provider) => {
    notify(provider, 'problem', `未能确认 ${agentTools[provider].name} 是否已卸载。请查看卸载窗口并重新检测，仍有问题请联系客服。`)
  }, async (provider, directory, isCurrent) => {
    // 选中的目录已经没有了，按名称仍能找到工具，不能把另一份也报成已卸载。
    unverifiedAfterRemoval.add(provider)
    await refresh(['system'], true)
    if (!isCurrent()) return
    const remaining = facts.system?.clis[provider]?.installDirectory
    const before = describeLocation(directory, deps.homeDirectory, deps.platform)
    const after = remaining && describeLocation(remaining, deps.homeDirectory, deps.platform)
    const verified = before && after && before !== after
    notify(provider, verified ? 'success' : 'problem', describeRemoval(provider, {
      removedDirectory: before ?? undefined, remainingDirectory: after ?? undefined, remainingUnknown: !verified,
    }))
  })

  /** 首页正在装的这一页也照样显示，两边说的是同一次安装。 */
  function operations(): AgentOperations {
    const shown = new Map([...tasks, ...installingAtHome])
    for (const id of AGENT_TOOL_IDS) {
      const progress = homeProgress(id)
      if (progress) shown.set(id, progress)
    }
    return shown
  }

  function homeProgress(id: AgentToolId): AgentToolProgress | null {
    const entry = deps.installs?.current(id)
    if (entry?.page !== 'home') return null
    const { kind, step, percent, cancellable } = entry
    return { kind, task: 'install', step, percent, cancellable }
  }

  function snapshot(): AgentsSnapshot {
    // 历史账号的安装包里不提星芒账号，两种账号互相不提。
    const accountLabel = deps.captureAccount()?.lease.siteId === 'xm' ? '星芒账号' : '当前账号'
    const interrupted = new Set(AGENT_TOOL_IDS.filter((id) => deps.installs?.interrupted(id)))
    const preparing = new Map(AGENT_TOOL_IDS.flatMap((id) => {
      const state = deps.installs?.preparing(id)
      return state ? [[id, state] as const] : []
    }))
    const shown = switchingImageSkill ? { ...facts, imageSkillAccount: 'switching' as const } : facts
    const result = buildAgentsSnapshot(shown, { operations: operations(), interrupted, preparing, needsRestart, homeDirectory: deps.homeDirectory, platform: deps.platform, accountLabel })
    // 盘点只能确认文件归属。保留管理窗口里的「连接」入口，不改变打开工具和换号时的归属判断。
    if (!workBuddyUnverified) return result
    return { ...result, tools: result.tools.map(tool => tool.id === 'workbuddy' && tool.source === 'account' ? { ...tool, source: null } : tool) }
  }

  function emit(build: (sessionRevision: number) => AgentsDomainEvent): void {
    if (disposed) return
    const account = deps.captureAccount()
    if (!account) return
    const event = build(account.lease.sessionRevision)
    for (const listener of [...listeners]) listener(event)
  }

  function publish(): void {
    emit((sessionRevision) => {
      const current = snapshot()
      lastPublished = JSON.stringify([sessionRevision, current])
      return { type: 'snapshot-changed', sessionRevision, snapshot: current }
    })
  }

  function publishChange(): void {
    const account = deps.captureAccount()
    if (account && JSON.stringify([account.lease.sessionRevision, snapshot()]) !== lastPublished) publish()
  }

  function notify(toolId: AgentToolId, tone: 'success' | 'problem', message: string, origin?: { action: 'launch' | 'change'; sessionRevision: number; conversationId?: string; restartHint?: string; warning?: true }): void {
    // 旧启动的失败也属于发起人。按原来的代次交给桥，换人后由桥丢弃。
    emit((sessionRevision) => ({ type: 'notice', sessionRevision, toolId, tone, message, ...origin }))
  }

  const silent: RendererMessageTarget = { isDestroyed: () => false, send: () => undefined }

  async function load(part: FactPart, force: boolean): Promise<Partial<AgentToolFacts>> {
    switch (part) {
      case 'system':
        removedDuringScan.clear()
        return { system: await deps.system.scan(force) }
      case 'externals': return { externals: await deps.operations.run('external-clients:scan', [force], silent) as ExternalClientStatus[] }
      case 'antigravity': return { antigravity: await deps.operations.run('antigravity:inspect', [], silent) as AntigravityStatus }
      case 'imageSkillAccount': return { imageSkillAccount: await deps.operations.imageSkill?.inspect() }
      case 'harness': return { harness: await deps.system.harness.inspect() }
      case 'deepSeekDesktop': {
        desktopScan = deps.deepSeekDesktop?.inspect()
        try {
          return {
            deepSeekDesktop: await desktopScan ?? null,
            deepSeekDesktopUninstallSupported: !!deps.deepSeekDesktop?.uninstall,
          }
        } finally {
          desktopScan = undefined
        }
      }
      case 'config': return { config: await deps.operations.run('config:get', [], silent) as AppConfigSummary }
    }
  }

  async function loadParts(parts: readonly FactPart[], force: boolean): Promise<void> {
    const account = deps.captureAccount()
    await Promise.all(parts.map(async (part) => {
      // 只有卸载以后才开始的现场检测能确认另一份。上一次检测即使晚回来也不算。
      const verifying = part === 'system' && force ? new Set(unverifiedAfterRemoval) : null
      let loaded: Partial<AgentToolFacts>
      try {
        loaded = await load(part, force)
      } catch (error) {
        // 看不出来就写“未能检测”，不当成没装：客户可能一直在用。
        deps.runtimeLog.exception('system', 'agents.inspect-failed', error, { part })
        loaded = { [part]: null }
      }
      // 配置、来源跟着账号走，看的时候换了人就不要了。装没装跟账号没关系。
      if (disposed || (accountParts.includes(part) && !account?.isCurrent())) return
      // 自检没结束前仍可能回滚。只在事务外观察，不能把临时配置当成已经生效的设置。
      if (part === 'config' && loaded.config && deps.platform === 'darwin' && !changing.has('codex')) void inspectMacCodexSettings()
      if (part === 'system' && loaded.system) {
        let system = loaded.system
        for (const provider of unverifiedAfterRemoval) {
          const status = system.clis[provider]
          if (verifying?.has(provider) && status && !status.detectionFailed
            && (!status.installed || await canVerifyRemainingCli(provider, status, deps.platform))) {
            unverifiedAfterRemoval.delete(provider)
          } else {
            system = withoutCli(system, provider, true)
          }
        }
        for (const provider of removedDuringScan) system = withoutCli(system, provider)
        loaded = { system }
      }
      facts = { ...facts, ...loaded, officialProviders: deps.system.officialProviders() }
      // 看到它已经退出了，下次打开用的就是新设置，不再提醒重开。平常那次盘点几分钟内是复用的，开没开着不算数。
      if (force && loaded.externals) loaded.externals.forEach(checkClaudeRestart)
      for (const id of AGENT_TOOL_IDS) {
        const { kind } = detectedStatus(id, facts)
        const { target } = agentTools[id]
        if (part === 'system' && kind === 'not-installed' && target.kind === 'cli') delegated.observedMissing(target.provider)
        if (kind !== 'installed') continue
        const failedAtHome = deps.installs?.failure(id, 'home')
        deps.installs?.forget(id)
        // 这一页以前没装成、后来在首页装好了：那句失败已经不对，「重试」还会再装一遍。重新安装没做完的不算，原来那份本来就在。
        if ((installingAtHome.has(id) || failedAtHome) && tasks.get(id)?.kind === 'failed') tasks.delete(id)
      }
      publishChange()
    }))
    if (parts.includes('externals')) void connectExternals()
  }

  /** 同一时间只看一遍，正看着又要看的合成下一遍。自己要的那一遍看完就答，后面又排上的不等：慢的电脑上一遍要好几秒。 */
  function refresh(parts: readonly FactPart[], force = false): Promise<void> {
    if (disposed) return Promise.resolve()
    const look = nextLook ??= queueLook()
    for (const part of parts) look.parts.add(part)
    look.force ||= force
    return look.done
  }

  function queueLook(): NonNullable<typeof nextLook> {
    const previous = looking
    const look = { parts: new Set<FactPart>(), force: false, done: Promise.resolve() }
    look.done = (async () => {
      try { await previous } catch { /* 前一遍没看成，不耽误这一遍。 */ }
      nextLook = null
      if (disposed) return
      if (look.parts.size === allParts.length) refreshedAt = now()
      await loadParts([...look.parts], look.force)
    })()
    looking = look.done
    return look
  }

  /** 刚装完、卸完，看看成没成。系统服务做完命令行工具、Codex 桌面端和 DeepSeek 会先喊一声，那时已经在看了，不再看第二遍。 */
  function lookAfterChange(id: AgentToolId): Promise<void> {
    const parts = partsFor(id)
    return lookSinceChange && parts.some((part) => part === 'system' || part === 'harness') ? lookSinceChange : refresh(parts)
  }

  function isBusy(id: AgentToolId): boolean {
    const task = tasks.get(id)
    return (task !== undefined && task.kind !== 'failed') || homeProgress(id) !== null || installingAtHome.has(id)
  }

  function updateTask(id: AgentToolId, change: Partial<AgentToolProgress>): void {
    const task = tasks.get(id)
    if (!task || task.kind === 'failed' || task.step === 'cancelling') return
    const next = { ...task, ...keepForward(task.step, change) }
    tasks.set(id, next)
    const { kind, step, percent, cancellable } = next
    sharedRuns.get(id)?.report({ kind, step, percent, cancellable })
    publishChange()
  }

  function progressTarget(id: AgentToolId): RendererMessageTarget {
    return {
      isDestroyed: () => false,
      send(channel, payload) {
        const change = progressChange(agentTools[id].target, channel, payload)
        if (change) updateTask(id, change)
      },
    }
  }

  async function describeFailure(error: unknown, task: 'install' | 'update', id: AgentToolId): Promise<AgentToolFailure> {
    const failure = describeInstallFailure(error, task, agentTools[id].target)
    if (failure.reason !== 'disk-space') return failure
    const diskSpace = await resolveInstallDiskShortage(error, id === 'deepseek' ? undefined : deps.readInstallDiskSpace)
    return diskSpace ? { ...failure, diskSpace } : failure
  }

  /** `work` 在换好文件以后还有别的事要做的，换好时叫一声 `changed`：等看清楚只等那以后的一遍。 */
  function begin(
    id: AgentToolId,
    task: AgentToolProgress['task'],
    work: (changed: () => void, signal: AbortSignal) => Promise<void | 'delegated' | 'removed'>,
    isCurrent: () => boolean = () => true,
  ): void {
    const { target } = agentTools[id]
    if (target.kind === 'cli') delegated.stop(target.provider)
    const cancellable = task !== 'uninstall'
    const step = target.kind === 'deepseek-desktop' ? (task === 'uninstall' ? 'install' : 'download') : 'runtime'
    tasks.set(id, { kind: 'waiting', task, step, percent: null, cancellable })
    const controller = new AbortController()
    aborts.set(id, controller)
    // 更新、重新安装时原来那份还能用，退出软件也不算「没装完」。
    if (deps.installs && task === 'install' && detectedStatus(id, facts).kind !== 'installed') {
      const run = deps.installs.start(id, 'agents', () => cancelOwnInstall(id))
      run.report({ step, cancellable })
      sharedRuns.set(id, run)
    }
    publishChange()
    void (async () => {
      let done = false
      let outcome: void | 'delegated' | 'removed' = undefined
      let look = null as Promise<void> | null
      let failure: AgentToolFailure | undefined
      try {
        outcome = await work(() => { look = lookAfterChange(id) }, controller.signal)
        done = true
        if (task !== 'uninstall' && !outcome && isCurrent()) deps.onInstallFinished?.({ name: agentTools[id].name, task, succeeded: true })
      } catch (error) {
        const cancelled = !isCurrent() || isInstallCancelledError(error) || aborts.get(id)?.signal.aborted === true
        // 卡片上写着「原因已写入运行日志」，这里就得真的写进去；日志那一层会脱敏。
        deps.runtimeLog.log(cancelled ? 'info' : 'warn', 'maintenance', 'agents.task.stopped', '智能体页的这次操作没有做完', {
          tool: id, task, ...(cancelled ? {} : { error }),
        })
        if (cancelled) tasks.delete(id)
        else if (task === 'uninstall') {
          tasks.delete(id)
          notify(id, 'problem', customerSentence(error, `${spaced(id)}未能卸载，请重试或联系客服。`))
        } else {
          const progress = tasks.get(id)
          const failed = await describeFailure(error, task, id)
          if (!isCurrent()) tasks.delete(id)
          else {
            if (failed.reason !== 'needs-restart') deps.onInstallFailure?.(id, error, progress?.kind !== 'failed' ? progress?.step : undefined, task)
            tasks.set(id, failed)
            failure = failed
            deps.onInstallFinished?.({ name: agentTools[id].name, task, succeeded: false })
          }
        }
      } finally {
        aborts.delete(id)
        sharedRuns.get(id)?.finish(done, failure)
        sharedRuns.delete(id)
      }
      // 做完的先看清楚再换，免得装好的闪一下「安装」；停下来的、没做成的马上说。
      if (done) updateTask(id, { cancellable: false })
      else publishChange()
      try {
        // 另窗卸载这时只开了窗口。现在再扫一遍既看不到结果，还会挡住回到主窗口时的只读检测。
        if (outcome === 'removed') await refresh(['system'], true)
        else if (outcome !== 'delegated') await (done ? look ?? lookAfterChange(id) : refresh(partsFor(id)))
      } finally {
        if (done) tasks.delete(id)
        publishChange()
      }
    })()
  }

  function changeDeepSeekDesktop(task: 'install' | 'uninstall'): AgentActionResult {
    const id = 'deepseek-desktop'
    const status = facts.deepSeekDesktop
    const desktop = deps.deepSeekDesktop
    if (!status) return refused('NOT_SUPPORTED', '请先重新检测 DeepSeek 桌面端。', true)
    if (!status.supported) return refused('NOT_SUPPORTED', '此电脑暂不支持 DeepSeek 桌面端，请使用命令行版。')
    if (!desktop?.[task]) return refused('NOT_SUPPORTED', '此版本的星芒暂不支持这项操作。')
    if (task === 'install' && status.installed) return refused('NOT_SUPPORTED', 'DeepSeek 桌面端已安装。')
    if (task === 'uninstall' && !status.installed) return refused('NOT_SUPPORTED', '未检测到已安装的 DeepSeek 桌面端。')
    // 排队时会重新检测，所以现在就记下客户看着点的是哪一份。
    const confirmed = status.installed ? { path: status.path, version: status.version } : null
    const account = deps.captureAccount()
    if (!account) return refused('READ_FAILED', '请先登录账号。')
    const isCurrent = () => !disposed && account.isCurrent()
    begin(id, task, async (_changed, stop) => {
      const work = deps.beginAccountWork()
      const signal = AbortSignal.any([work.signal, stop])
      let writing = false
      function assertCurrent(): void {
        if (writing) return
        if (signal.aborted || !isCurrent() || !work.isCurrent() || aborts.get(id)?.signal !== stop) throw new InstallCancelledError()
      }
      try {
        assertCurrent()
        const request: DeepSeekDesktopChange = {
          signal,
          assertCurrent,
          async assertAllowed() {
            assertCurrent()
            if (task === 'uninstall' || writing) return
            // 只取消这次等待账号答复。下载和解包要等底层清完临时文件才交给下一次。
            await raceAbort(deps.operations.assertInstallAccount(id, signal), signal)
            assertCurrent()
          },
          report(phase, percent) {
            if (aborts.get(id)?.signal !== stop) return
            if (phase === 'installing') {
              // 系统程序接手后，取消和换账号都不能打断这次写入。结束时仍只通知发起人。
              assertCurrent()
              writing = true
              work.release()
              aborts.delete(id)
            }
            const change = phaseChange(phase, percent)
            if (change) updateTask(id, change)
          },
        }
        await (confirmed ? desktop.uninstall?.({ ...request, confirmed }) : desktop.install?.(request))
        assertCurrent()
        if (isCurrent()) notify(id, 'success', task === 'install'
          ? 'DeepSeek 桌面端已安装，使用原版的账号设置。'
          : 'DeepSeek 桌面端已卸载，设置和历史对话已保留。')
      } catch (error) {
        if (signal.aborted) throw new InstallCancelledError()
        throw error
      } finally {
        if (!writing) work.release()
      }
    }, isCurrent)
    return accepted
  }

  async function installHarness(id: AgentToolId, target: RendererMessageTarget, stop: AbortSignal): Promise<void> {
    const work = deps.beginAccountWork()
    try {
      await deps.system.harness.install({
        signal: AbortSignal.any([work.signal, stop]),
        run: (operation) => work.run(operation),
        isCurrent: () => work.isCurrent(),
      }, target, {
        waiting: () => updateTask(id, { kind: 'waiting' }),
        started: () => updateTask(id, { kind: 'running', step: 'runtime', percent: null }),
      })
    } finally {
      work.release()
    }
  }

  /** 装好后还有提示时交回那句话。只卸了选中那份、不能继续装时，交回实际卸载结果。 */
  async function runInstaller(id: AgentToolId, task: 'install' | 'update', progress: RendererMessageTarget, signal: AbortSignal, targetId?: string): Promise<string | ToolUninstallResult | undefined> {
    const { target } = agentTools[id]
    // Mac 上换掉装着的那一份要说明是更新；Windows 上装和更新是同一件事。
    const desktopRequest = task === 'update' && deps.platform === 'darwin' ? [{ update: true, closeRunning: false }] : []
    switch (target.kind) {
      case 'cli': {
        const status = facts.system?.clis[target.provider]
        const update = task === 'update' && status ? cliUpdateTarget(target.provider, status) : null
        // 官方安装器装的那份先卸掉，不在它旁边另装一份。
        if (update && status && replacesNativeInstall(target.provider, status)) {
          if (!targetId || targetId !== status.uninstall.targetId) throw new Error('请重新检测并确认要更新的安装位置。')
          const removed = await deps.operations.run('cli:uninstall', [target.provider, { reinstall: true, targetId }], progress) as ToolUninstallResult
          if (removed.remainingDirectory || removed.remainingUnknown) {
            if (removed.remainingUnknown) unverifiedAfterRemoval.add(target.provider)
            return removed
          }
          if (removed.outcome !== 'uninstalled') throw new Error('未能确认原来的版本已移除，本次未更新。请重新检测。')
        }
        await deps.operations.run('cli:install', update?.version ? [target.provider, update.version] : [target.provider], progress)
        return
      }
      case 'codex-desktop':
        await deps.operations.run('desktop:install-codex', desktopRequest, progress)
        return
      case 'external':
        await deps.operations.run('external-clients:install', [target.tool, ...desktopRequest], progress)
        return
      case 'antigravity': {
        const result = await deps.operations.run('antigravity:install', [target.target], progress) as AntigravityInstallResult
        return result.configureError ? `${spaced(id)}已安装，开始使用时会再次配置账号。` : undefined
      }
      case 'deepseek':
        await installHarness(id, progress, signal)
    }
  }

  function startInstall(id: AgentToolId, task: 'install' | 'update', targetId?: string): void {
    const account = deps.captureAccount()
    begin(id, task, async (changed, signal) => {
      const { target } = agentTools[id]
      const progress = progressTarget(id)
      // 只在安装器接手前允许立即结束。更新可能先卸后装，沿用安装器原有的取消边界。
      const checksInHandler = target.kind === 'antigravity' || (task === 'install' && target.kind !== 'deepseek')
      // Antigravity 接手后也能取消，但要等它停下、清好下载的文件，不能提前当成结束。
      const checking = new AbortController()
      const stopChecking = () => checking.abort(signal.reason)
      if (target.kind === 'deepseek') {
        await raceAbort(deps.operations.assertInstallAccount(id, signal), signal)
        signal.throwIfAborted()
      } else if (checksInHandler) {
        // 账号检查可能供多次安装共用。取消只结束本次等待，迟到的答复不能启动安装器。
        signal.addEventListener('abort', stopChecking, { once: true })
        onInstallReady(progress, signal, () => {
          if (signal.aborted || aborts.get(id)?.signal !== signal) throw new InstallCancelledError()
          signal.removeEventListener('abort', stopChecking)
          if (target.kind === 'antigravity') return signal
          aborts.delete(id)
        })
      }
      const installing = runInstaller(id, task, progress, signal, targetId)
      const unfinished = await (checksInHandler ? raceAbort(installing, checking.signal) : installing)
      if (typeof unfinished === 'object') {
        // 换装到此结束。另一份有自己的版本和管理入口，不能让上一份的「重试」盖住它。
        const manual = unfinished.outcome === 'manual-required' ? '还有文件需要处理。' + customerSentence(unfinished.manualHelp.reason, '请联系客服协助处理。') : ''
        if (account?.isCurrent()) notify(id, unfinished.remainingUnknown || manual ? 'problem' : 'success', describeRemoval(id, unfinished) + manual)
        return 'removed' as const
      }
      if (unfinished) {
        notify(id, 'problem', unfinished)
        return
      }
      const provider = configProvider(id)
      if (provider && deps.system.toolSetup) {
        changed()
        updateTask(id, { kind: 'running', step: 'configure', percent: null, cancellable: false })
        const readiness = await deps.system.toolSetup.whenReady(provider)
        if (readiness.status === 'needs-attention') {
          if (account?.isCurrent()) notify(id, 'problem', `${spaced(id)}已安装，账号尚未配置：${customerSentence(readiness.reason, '请稍后重试。')}`)
          return
        }
      }
      if (target.kind === 'external') connectAfterLogin.add(target.tool)
      // 外部桌面应用这时候账号还没接好，不说已经能对话。
      notify(id, 'success', `${spaced(id)}${task === 'update' ? '已更新' : `已装好，可以开始${target.kind === 'external' ? '使用' : '对话'}`}`)
    })
  }

  function connectPorts(account: ActiveAccount, onlyIfAnotherAccount = false) {
    const run = deps.operations.run
    return {
      onlyIfAnotherAccount,
      readConfig: () => run('config:get', [], silent) as Promise<AppConfigSummary>,
      listKeys: (page: number) => run('account:list-keys', [{ page, pageSize: 100 }], silent) as Promise<AccountKeysPage>,
      usableGroups: async () => ((await run('account:list-groups', [], silent)) as { name: string }[]).map(({ name }) => name),
      claudeKey: async () => (await run('account:get-key-options', ['claude'], silent) as AccountKeyOptions).automatic,
      listModels: (credential: ExternalConnectCredential) => (credential.kind === 'configured'
        ? run('models:list-configured', [credential.provider], silent)
        : run('account:list-key-models', [credential.keyId], silent)) as Promise<string[]>,
      ownModels: deps.readWorkBuddyOwnModels,
      async configure(tool: ExternalClientStatus['tool'], input: object) {
        // 重试只表示再连接一次。等型号清单时如果换了账号，必须回到原来的换号确认。
        if (tool === 'workbuddy' && workBuddyUnverified && !onlyIfAnotherAccount) {
          const latest = await deps.inspectExternalClient(tool)
          if (!account.isCurrent() || !latest?.installed || latest.cachedAt || latest.detectionError || latest.configurationError
            || latest.usesAnotherAccount) throw new Error(changedSourceMessage)
        }
        return run('config:configure-external-tool', onlyIfAnotherAccount ? [tool, input, true] : [tool, input], silent) as Promise<ExternalClientConfigResult>
      },
    }
  }

  function workBuddyRetryMessage(kept?: string): string {
    const label = deps.captureAccount()?.lease.siteId === 'xm' ? '星芒账号' : '当前账号'
    const retry = `WorkBuddy 设置已保存，但未能确认连接。请在管理窗口点「连接${label}」重试。`
    if (!kept) return retry
    const name = isCliModelName(kept) && redactSecretPatterns(kept) === kept ? kept : '同名模型'
    return customerSentence(`${retry}原有的 ${name} 未改动。`, retry)
  }

  /** 装好、登录以后替客户连一次。同一个账号、同一份安装只试一次，没连成就等他自己点。 */
  async function connectExternals(): Promise<void> {
    const account = deps.captureAccount()
    if (!account || !facts.externals) return
    for (const status of facts.externals) {
      if (status.tool !== 'workbuddy' && !(status.tool === 'claudeDesktop' && connectAfterLogin.has(status.tool))) continue
      if (!connectsAutomatically(status)) continue
      const attempt = JSON.stringify([account.lease.siteId, account.lease.userId, status.tool, status.path])
      if (connectAttempts.has(attempt)) continue
      connectAttempts.add(attempt)
      try {
        // 密钥多半借的是命令行工具那把，等它写好再挑。
        await deps.system.toolSetup?.whenReady(status.tool === 'claudeDesktop' ? 'claude' : 'codex')
        if (!account.isCurrent()) return
        const outcome = await connectExternalClient(status.tool, connectPorts(account), account.isCurrent, true)
        if (disposed || !account.isCurrent()) return
        deps.runtimeLog.log(outcome === 'unverified' ? 'warn' : 'info', 'config', 'agents.external-connect', '桌面应用自动连接账号', { tool: status.tool, outcome })
        if (outcome === 'connected' || outcome === 'unverified') {
          if (status.tool === 'workbuddy') workBuddyUnverified = outcome === 'unverified'
          await refresh(['externals'])
          if (outcome === 'unverified' && account.isCurrent() && workBuddyUnverified) notify('workbuddy', 'problem', workBuddyRetryMessage())
        }
      } catch (error) {
        deps.runtimeLog.exception('config', 'agents.external-connect-failed', error, { tool: status.tool })
      }
    }
  }

  function inspectRunning(provider: ActiveProviderId): Promise<RunningToolsReport | null> {
    return (deps.operations.run('tools:inspect-running', [[provider]], silent) as Promise<RunningToolsReport>).catch(() => null)
  }

  async function beforeConfigChange(provider: ActiveProviderId): Promise<ToolSettingsReading | null> {
    const before = deps.readSettings(provider)
    if (provider === 'codex' && deps.platform === 'darwin') await inspectMacCodexSettings(undefined, before)
    return before
  }

  async function afterConfigChange(
    provider: ActiveProviderId, before: ToolSettingsReading | null, isCurrent: () => boolean, result?: ChangeResult,
  ): Promise<string | undefined> {
    const after = deps.readSettings(provider)
    const macCodex = provider === 'codex' && deps.platform === 'darwin'
    if (macCodex) await inspectMacCodexSettings(result?.runningTools?.codexDesktopRunning === false ? 'stopped' : undefined, after)
    // 原样重存不提示，也不撤销上一次确实改过、还在等原版退出的记号。
    if (before && after && (before.fingerprint === after.fingerprint
      || (provider === 'codex' && before.effectiveFingerprint && before.effectiveFingerprint === after.effectiveFingerprint
        && before.loginFingerprint === after.loginFingerprint))) return
    if (!isCurrent()) return
    const report = result?.runningTools ?? await inspectRunning(provider)
    if (!isCurrent()) return
    if (macCodex && !result?.runningTools && report?.codexDesktopRunning === false) {
      // 这份进程检查早于下一次保存，不能顺带清掉另一份设置的变化记录。
      const current = deps.readSettings(provider)
      if (after && current?.fingerprint === after.fingerprint) await inspectMacCodexSettings('stopped', current)
      if (!isCurrent()) return
    }
    if (report?.running.includes(provider)) needsRestart.add(provider)
    if (macCodex) {
      const cli = result?.target && report ? describeRunningTools({ ...report, codexDesktopRunning: false }, result.target) : ''
      let desktop = report?.codexDesktopRunning === false ? '' : macRestartHint
      // 等运行检查的这段时间里，客户可能刚用新设置打开了桌面端。与「打开原版」按同一份记录判断。
      if (report?.codexDesktopRunning && before?.effectiveFingerprint && after?.effectiveFingerprint) {
        const started = await deps.macCodexLaunchTime().catch(() => null)
        if (!isCurrent()) return
        const status = await inspectMacCodexSettings(started)
        if (!isCurrent()) return
        if (status === 'current') desktop = ''
        if (status === 'outdated') desktop = quitMacCodex
      }
      return cli + desktop || undefined
    }
    if (provider === 'codex' && offersCodexDesktopRestart(report)) needsRestart.add('codex-desktop')
    if (result?.target) return report ? describeRunningTools(report, result.target) || undefined : restartHint(provider)
  }

  /** 选文件夹、弹确认框或读取模型期间，客户都可能手工改过配置。这里不使用卡片的旧快照。 */
  async function readSource(id: AgentToolId): Promise<AgentToolFacts> {
    const { target } = agentTools[id]
    if (target.kind === 'antigravity') {
      const { antigravity } = await load('antigravity', false)
      if (!antigravity) throw new Error('未能确认 Antigravity 的账号来源。')
      return { antigravity, officialProviders: [] }
    }
    if (target.kind === 'external') {
      const status = await deps.inspectExternalClient(target.tool)
      return { externals: [status], officialProviders: [] }
    }
    const { config } = await load('config', false)
    return { config, officialProviders: deps.system.officialProviders() }
  }

  async function requireOtherAccount(id: AgentToolId, account: ActiveAccount): Promise<AgentToolFacts> {
    if (configProvider(id)) noteToolConfigWrite()
    const current = await readSource(id)
    if (!account.isCurrent() || !usesAnotherAccount(id, current)) throw new Error(changedSourceMessage)
    return current
  }

  function launchFingerprint(id: AgentToolId, current: AgentToolFacts): string | undefined {
    const provider = configProvider(id)
    if (provider) {
      const reading = deps.readSettings(provider)
      return reading?.effectiveFingerprint ?? reading?.fingerprint
    }
    const { target } = agentTools[id]
    if (target.kind === 'antigravity' && current.antigravity) return antigravityLaunchFingerprint(current.antigravity)
    if (target.kind !== 'external') return
    const status = current.externals?.find(entry => entry.tool === target.tool)
    return status && externalLaunchFingerprint(status)
  }

  async function forgetLaunchChoice(id: AgentToolId, account: ActiveAccount): Promise<void> {
    // 两个入口分开问，但换来源改的是同一份配置。
    const tools: AgentToolId[] = configProvider(id) === 'codex' ? ['codex', 'codex-desktop']
      : agentTools[id].target.kind === 'antigravity' ? ['antigravity', 'antigravity-desktop'] : [id]
    await Promise.all(tools.map(tool => launchAccountChoice(deps.launchChoiceDirectory, account.lease, tool).forget()))
  }

  async function changeSource(id: AgentToolId, source: AccountSourceTarget, guard?: ActiveAccount, expected?: string): Promise<ChangeResult | null> {
    const { target } = agentTools[id]
    const provider = configProvider(id)
    const current = guard ? await requireOtherAccount(id, guard) : facts
    if (expected && expected !== launchFingerprint(id, current)) throw new Error(changedSourceMessage)
    if (provider) {
      const result = await deps.operations.run('config:switch-account-source', guard ? [provider, source, true] : [provider, source], silent) as AccountSourceSwitchResult | null
      return result === null ? null : sourceMessage(provider, source, result)
    }
    if (target.kind === 'antigravity') {
      return await deps.operations.run('antigravity:switch-source', guard ? [source, true] : [source], silent) as AntigravitySourceSwitchResult
    }
    if (target.kind !== 'external') throw new Error('这个工具不能切换账号')
    const previous = current.externals?.find(({ tool }) => tool === target.tool)
    let message = ''
    // 从官方登录回来才需要切换登录模式。另一账号的网关本来就在用，保持模式和其他设置。
    let reconnect = target.tool !== 'claudeDesktop' || !!guard
    if (!reconnect) {
      const result = await deps.operations.run('external-clients:switch-source', [target.tool, source], silent) as ExternalClientSourceSwitchResult
      if (result.outcome === 'switched') message = result.message
      else reconnect = true
    }
    if (reconnect) {
      const account = guard ?? deps.captureAccount()
      if (!account?.isCurrent()) throw new Error('账号已变化，请重试。')
      const outcome = await connectExternalClient(target.tool, connectPorts(account, !!guard), account.isCurrent, false, guard ? previous?.model : undefined)
      if (outcome === 'unverified') return { message: workBuddyRetryMessage(), verified: false }
      if (typeof outcome === 'object' && 'kept' in outcome) {
        // 客户平时选的那个名字还是他自己的服务，不说清楚他会以为已经在用星芒账号。
        if (outcome.unverified) return { message: workBuddyRetryMessage(outcome.kept), verified: false }
        return { message: `已加入模型 ${outcome.added}，原有的 ${outcome.kept} 未改动。请在 WorkBuddy 中选择新加入的模型。` }
      }
      if (typeof outcome === 'object') {
        const model = outcome.model
        const modelNotice = model && model !== previous?.model
          ? isCliModelName(model) && redactSecretPatterns(model) === model
            ? `原型号不可用，已换为 ${model}。`
            : '原型号不可用，已换为当前账号可用的型号。'
          : undefined
        return { message: modelNotice ? '已换成当前账号。' + modelNotice : message, modelNotice, restartRequired: outcome.restartRequired }
      }
      if (outcome === 'name-taken') throw new Error('WorkBuddy 里已有同名的模型，设置未改动。请先在 WorkBuddy 中移除同名模型，再重新连接。')
      if (outcome !== 'connected') throw new Error(outcome === 'stale' ? '账号已变化，请重试。' : '当前账号没有适用于该工具的模型，请联系客服。')
    }
    return { message }
  }

  function quitToApply(id: AgentToolId): string {
    return `请完全退出 ${spaced(id)}后重新打开，让新的账号设置生效。`
  }

  async function applyChange(
    id: AgentToolId, account: ActiveAccount, work: (account: ActiveAccount) => Promise<ChangeResult | null>, verifyAccount: boolean,
  ) {
    const provider = configProvider(id)
    const before = provider ? await beforeConfigChange(provider) : null
    if (!account.isCurrent()) return
    const result = await work(account)
    // 确认框点了取消的什么都没改，原来答应过的照旧算数。
    if (result !== null && (provider || agentTools[id].target.kind === 'external' || agentTools[id].target.kind === 'antigravity')) await forgetLaunchChoice(id, account)
    if (!account.isCurrent()) return
    if (result === null) {
      // 取消时仍需刷新，弹框前客户可能刚在别处切到了 DeepSeek。
      await refresh(['config'])
      return null
    }
    let hint = provider ? await afterConfigChange(provider, before, account.isCurrent, result) : undefined
    if (!account.isCurrent()) return
    if (id === 'workbuddy') workBuddyUnverified = result.verified === false
    await refresh(partsFor(id))
    if (!account.isCurrent()) return
    // 以写完以后现看的为准：选来源、核对型号的这段时间里，客户可能刚打开或刚关掉它。看不出来就当开着。
    const { target } = agentTools[id]
    if (target.kind === 'external' && target.tool === 'claudeDesktop') {
      const status = result.restartRequired === false ? undefined : await deps.inspectExternalClient(target.tool).catch(() => undefined)
      if (!account.isCurrent()) return
      pendingClaudeProcesses = status?.[externalClientProcessIds]
      if (result.restartRequired !== false && (!status || status.detectionError || status.running)) {
        needsRestart.add(id)
        hint = quitToApply(id)
      } else needsRestart.delete(id)
      publish()
    }
    if (verifyAccount && currentSource(id, facts) !== 'account') throw new Error(unverifiedSourceMessage)
    const unverified = result.verified === false ? customerSentence(result.message, '已换成当前账号，但未能确认可用') : undefined
    return { message: customerSentence(result.message, '已切换'), hint, unverified, modelNotice: result.modelNotice }
  }

  /** 改配置的活一个工具一次只做一件；Codex 两端共用一份配置，算同一个。 */
  function change(id: AgentToolId, fallback: string, work: (account: ActiveAccount) => Promise<ChangeResult | null>, verifyAccount = false): AgentActionResult {
    const key = changeKey(id)
    const account = deps.captureAccount()
    if (!account) return refused('READ_FAILED', '请先登录账号。')
    if (isBusy(id) || changing.has(key) || openingConfig(id)) return refused('TOOL_BUSY', `${spaced(id)}正在处理上一项操作，请稍后再试。`, true)
    if (detectedStatus(id, facts).kind !== 'installed') return refused('NOT_SUPPORTED', `请先安装 ${agentTools[id].name}。`)
    changing.set(key, verifyAccount ? 'account' : 'settings')
    const origin = { action: 'change', sessionRevision: account.lease.sessionRevision } as const
    void (async () => {
      try {
        const result = await applyChange(id, account, work, verifyAccount)
        if (!account.isCurrent()) return
        if (!result) return emit((sessionRevision) => ({ type: 'change-cancelled', sessionRevision, toolId: id }))
        if (id === 'workbuddy' && result.unverified) return notify(id, 'problem', result.unverified, origin)
        notify(id, 'success', result.message, result.hint ? { ...origin, restartHint: result.hint } : origin)
      } catch (error) {
        deps.runtimeLog.exception('config', 'agents.change-failed', error, { tool: id })
        if (account.isCurrent()) await refresh(partsFor(id))
        const message = error instanceof AccountSourceRollbackError
          ? '账号切换未完成，自动恢复也未完成。请在「设置 › 数据隐私」中点「查看备份」，恢复切换前的配置。'
          : describeChangeFailure(error, fallback)
        if (account.isCurrent()) notify(id, 'problem', message, origin)
      } finally {
        changing.delete(key)
        // 没改成时界面上那个选中的也要跳回原来的。
        publish()
      }
    })()
    return accepted
  }

  /**
   * 走配置窗口那条现成的保存：核对密钥、先备份再写、写坏了退回，并记成客户自己填的，以后自动写密钥时不动它。
   * 明文只交给那两条，失败的原因也不原样记日志：服务器的回话里可能带着它。
   */
  async function saveOwnKey(id: AgentToolId, provider: ActiveProviderId, apiKey: string): Promise<AgentActionResult> {
    const account = deps.captureAccount()
    if (!account) return refused('CREDENTIAL_NOT_SAVED', '请先登录账号。')
    changing.set(provider, 'settings')
    try {
      const listed = modelsFor(provider, await deps.operations.run('models:list', [apiKey], silent) as string[])
      if (!account.isCurrent()) return refused('CREDENTIAL_NOT_SAVED', '账号已更换，请重新填写。')
      const model = resolveDefaultCliModel(provider, listed, facts.config?.providers[provider]?.model)
      if (!model) return refused('CREDENTIAL_NOT_SAVED', `该 API Key 没有适用于 ${agentTools[id].name} 的模型。`)
      const before = await beforeConfigChange(provider)
      // 核对时账号换了，这把是给上一个账号那边填的，不能写到新账号名下。
      if (!account.isCurrent()) return refused('CREDENTIAL_NOT_SAVED', '账号已更换，请重新填写。')
      const mode = configRepairIssue(facts.config?.providers[provider]) ? 'repair' : 'merge'
      await deps.operations.run('config:save', [{ provider, apiKey, model, mode }], silent)
      await forgetLaunchChoice(id, account)
      if (!account.isCurrent()) return accepted
      const hint = await afterConfigChange(provider, before, account.isCurrent)
      return hint ? { ok: true, data: { accepted: true, restartHint: hint } } : accepted
    } catch (error) {
      deps.runtimeLog.log('warn', 'config', 'agents.own-key-failed', '客户自己填的密钥没有保存', { tool: id, network: classifyNetworkFailure(error) ?? 'none' })
      return refused('CREDENTIAL_NOT_SAVED', describeOwnKeyFailure(error, apiKey), true)
    } finally {
      changing.delete(provider)
      if (account.isCurrent()) await refresh(partsFor(id))
      publish()
    }
  }

  /** 重新检测时顺带补：装着、却还没接好账号的。 */
  async function retryMissingKeys(): Promise<void> {
    const setup = deps.system.toolSetup
    if (!setup || disposed) return
    const states = setup.states()
    const waiting = new Set<ActiveProviderId>()
    for (const { id } of snapshot().tools) {
      const provider = configProvider(id)
      if (!provider || detectedStatus(id, facts).kind !== 'installed') continue
      const state = states[provider]
      if (state.kind === 'not-installed' || (state.kind === 'needs-attention' && state.action === 'retry')) waiting.add(provider)
    }
    if (!waiting.size) return
    await Promise.all([...waiting].map((provider) => setup.retry(provider)))
    await refresh(['config'])
  }

  function configReadable(provider: ActiveProviderId): boolean {
    const config = facts.config?.providers[provider]
    return !!config && !config.configReadFailed
  }

  function retryConfigRead(): Promise<void> {
    // 文件解除占用时，大小、时间可能都没变。让 config:get 的短时缓存也作废，只重读配置，不重新扫描安装状态。
    noteToolConfigWrite()
    return refresh(['config'])
  }

  async function withReadableConfig(
    provider: ActiveProviderId | null,
    work: () => AgentActionResult | Promise<AgentActionResult>,
  ): Promise<AgentActionResult> {
    if (provider && !configReadable(provider)) {
      const account = deps.captureAccount()
      await retryConfigRead()
      if (!account?.isCurrent()) return refused('READ_FAILED', '账号已更换，请重试。', true)
      if (!configReadable(provider)) return refused('READ_FAILED', unreadableConfigMessage, true)
    }
    return work()
  }

  /** 只给这一次的决定。等工具打开成功，才记住沿用过期密钥。 */
  async function prepareAccount(provider: ActiveProviderId, toolName: string, assertSameAccount: () => void): Promise<'ready' | 'keep' | 'cancel'> {
    function assertUsableConfig(): void {
      assertSameAccount()
      if (!configReadable(provider)) throw new Error(unreadableConfigMessage)
      const repair = configRepairAttention(facts.config?.providers[provider])
      if (repair) throw new Error(repair.reason)
    }
    // 客户可能在页面打开后改了文件。只更新配置，让「管理」在收到打开失败的提示前就能重新选择原来的来源。
    if (configReadable(provider)) await refresh(['config'])
    else await retryConfigRead()
    assertUsableConfig()
    const setup = deps.system.toolSetup
    if (!setup) return 'ready'
    let readiness = await setup.whenReady(provider)
    assertSameAccount()
    // 上一次没写成，或者登录以后客户自己才装上：先补一次，别把旧的结果交给客户。
    const retry = readiness.status === 'needs-attention' && readiness.action === 'retry'
    if (retry) {
      await setup.retry(provider)
      assertSameAccount()
      readiness = await setup.whenReady(provider)
      assertSameAccount()
    }
    // 等账号接好期间文件也可能变坏。即使重读时已经恢复，这次也仍按 whenReady 的结论拦下。
    if (retry || (readiness.status === 'needs-attention' && readiness.blockLaunch)) await retryConfigRead()
    assertUsableConfig()
    // 上次已经打开过也只沿用到本次结束。失败或取消后，下次再给客户更换的机会。
    const kept = keptExpiredKeys.delete(provider)
    if (readiness.status === 'needs-attention' && readiness.action === 'confirm-key') {
      const choice = kept ? 'keep' : await deps.confirmExpiredKey(toolName)
      assertSameAccount()
      if (choice === 'cancel') return 'cancel'
      if (choice === 'replace') {
        await setup.confirmReplacement(provider)
        assertSameAccount()
        readiness = await setup.whenReady(provider)
        assertSameAccount()
        await retryConfigRead()
        assertUsableConfig()
        // 客户点了更换却没换成，不能当没事一样用旧的打开。
        if (readiness.status === 'needs-attention') throw new Error(customerSentence(readiness.reason, '密钥未能更换，请重试。'))
      }
    }
    if (readiness.status === 'ready') return 'ready'
    if (readiness.blockLaunch) throw new Error(readiness.reason)
    // 客户自己接的、用官方登录的照样能打开，只拦真的什么账号都没有的。
    const config = facts.config?.providers[provider]
    if (config?.hasApiKey || config?.officialLoginPresent) return readiness.action === 'confirm-key' ? 'keep' : 'ready'
    throw new Error(customerSentence(readiness.reason, '账号尚未配置，请稍后重试。'))
  }

  async function chooseWorkspace(target: RendererMessageTarget): Promise<string | null> {
    return await deps.operations.run('workspace:choose', [{ createStarter: true, firstOpen: true }], target) as string | null
  }

  async function inspectMacCodexSettings(started?: number | 'stopped' | null, reading?: ToolSettingsReading | null): Promise<'current' | 'outdated' | 'unknown'> {
    try {
      return await deps.macCodexSettings(started, reading)
    } catch {
      // 记录失败不能把已写好的设置报成保存失败，也不能挡住启动。
      return 'unknown'
    }
  }

  function openingConfig(id: AgentToolId): boolean {
    if (agentTools[id].target.kind === 'antigravity') return opening.has('antigravity') || opening.has('antigravity-desktop')
    const provider = configProvider(id)
    return opening.has(id) || (provider === 'codex' && (opening.has('codex') || opening.has('codex-desktop')))
  }

  /** 返回 null 表示客户取消。只有明确选了照旧打开，才在这个账号下记住这一家。 */
  async function checkLaunchAccount(id: AgentToolId, account: ActiveAccount, assertCurrent: () => void): Promise<LaunchAccountDecision | null> {
    const current = await readSource(id).catch(() => null)
    assertCurrent()
    const provider = configProvider(id)
    if (!current || (provider && (!current.config?.providers[provider] || current.config.ownershipPending))) {
      if (usesAnotherAccount(id, facts) || !provider) throw new Error('未能确认账号来源，请重新检测后再打开。')
      return { hint: '。未能确认账号来源，请在「…」（管理）中核对' }
    }
    if (current.antigravity?.accountUnverified) throw new Error('未能确认 Antigravity 使用的账号，请重新检测后再打开。')
    if (!usesAnotherAccount(id, current)) {
      if (currentSource(id, current) !== null) await forgetLaunchChoice(id, account)
      if (needsRestart.has(id) && current.externals?.[0]) {
        checkClaudeRestart(current.externals[0])
        if (needsRestart.has(id)) throw new Error(quitToApply(id))
        publishChange()
      }
      return { hint: mayUseAnotherAccount(id, current) ? '。该工具可能未使用当前账号，请在「…」（管理）中确认「账号来源」' : '' }
    }
    if (changing.has(changeKey(id))) throw new Error('正在更改工具设置，请稍后再试。')
    const preference = launchAccountChoice(deps.launchChoiceDirectory, account.lease, id)
    const fingerprint = launchFingerprint(id, current)
    const kept = await preference.isKept(fingerprint)
    assertCurrent()
    const choice = kept ? 'keep' : await deps.confirmAnotherAccount(agentTools[id].name)
    assertCurrent()
    if (choice === 'cancel') return null
    if (choice === 'keep') {
      // 读偏好、等客户回答期间，工具可能换成了第三个账号。
      const latest = await requireOtherAccount(id, account)
      if (!fingerprint) throw new Error('未能核实工具当前使用的账号，请重新检测后再打开。')
      if (fingerprint !== launchFingerprint(id, latest)) throw new Error(changedSourceMessage)
      if (kept) return { hint: '', keptFingerprint: fingerprint }
      try {
        await preference.remember(fingerprint, assertCurrent)
      } catch {
        assertCurrent()
        return { choice, keptFingerprint: fingerprint, hint: '。未能记住这次选择，下次打开时会再次询问' }
      }
      return { choice, keptFingerprint: fingerprint, hint: '' }
    }
    let notice: string | undefined
    try {
      const changed = await applyChange(id, account, active => changeSource(id, 'account', active, fingerprint), true)
      notice = changed?.modelNotice ?? changed?.unverified
      assertCurrent()
    } catch (error) {
      if (account.isCurrent()) await refresh(partsFor(id))
      throw new Error(describeChangeFailure(error, '未能换成当前账号，请重新检测。'))
    }
    if (agentTools[id].target.kind === 'external' && needsRestart.has(id)) throw new Error((notice ?? '') + quitToApply(id))
    // 换好了、也打开了，但自检说现在还用不了，跟单点「换成当前账号」说一样的话。
    return { choice, hint: notice ? '。' + notice.replace(/。$/, '') : '' }
  }

  /** 只有核实过是默认工作区才沿用原来的打开方式。排队、弹框以后要重新核对，目录变了不能替客户换一个。 */
  async function resolveLaunchProject(id: AgentToolId, conversationId: string, window: RendererMessageTarget, assertSameAccount: () => void) {
    const resolve = deps.resolveConversationWorkspace
    if (!resolve || (id !== 'claude' && id !== 'codex' && id !== 'codex-desktop' && id !== 'deepseek')) {
      throw new Error('暂时无法确认这段对话的工作文件夹，请稍后重试。')
    }
    const provider = id === 'codex-desktop' ? 'codex' : id === 'deepseek' ? 'dsh' : id
    const workspace = await resolve(conversationId, provider)
    const verify = async () => {
      assertSameAccount()
      const current = await resolve(conversationId, provider)
      assertSameAccount()
      if (current !== workspace) throw new Error('这段对话的工作文件夹已更改，请重新打开。')
    }
    // DeepSeek 的终端由它自己那一段打开，这里只认准文件夹。
    if (workspace === null || id === 'deepseek') return { workspace, verify, launch: null }
    const launch = deps.operations.launchProject
    if (!workspace?.trim() || !launch) throw new Error('暂时无法打开这段对话的工作文件夹，请稍后重试。')
    return {
      workspace,
      verify,
      launch: (mode: 'open' | 'restart') => launch(id, mode, window, { workspace, verify }),
    }
  }

  /** 真打开了回一句要说的话；客户自己选了不打开回 null。需要手动退出不算启动异常。 */
  async function openTool(
    id: AgentToolId, window: RendererMessageTarget, account: ActiveAccount,
    conversationId?: string,
  ): Promise<LaunchSuccess | { problem: string } | null> {
    const { target } = agentTools[id]
    const done = { message: `已打开 ${agentTools[id].name}` }
    const provider = configProvider(id)
    // 等密钥写好、选文件夹都可能等很久，中间换了账号就不能再用新账号的配置打开。
    function assertSameAccount(): void {
      if (!account.isCurrent()) throw new Error('账号已更换，请重新打开。')
    }
    // 确认密钥时客户也可能重新选项目。先记下点「打开原版」时的目标，交给工具前再核对。
    // DeepSeek 桌面端没有指定文件夹的办法，只管把它打开。
    const project = conversationId === undefined || id === 'deepseek-desktop' ? null : await resolveLaunchProject(id, conversationId, window, assertSameAccount)
    if (project) assertSameAccount()
    const choice = provider ? await prepareAccount(provider, agentTools[id].name, assertSameAccount) : 'ready'
    if (choice === 'cancel') return null
    if (provider) assertSameAccount()
    function launched(result: CliLaunchResult | undefined, hint: string): LaunchSuccess | null {
      if (result?.declined) return null
      if (provider && choice === 'keep' && account.isCurrent()) keptExpiredKeys.add(provider)
      const extra = (result?.workspaceReadOnly ? '，所选文件夹为只读，AI 无法修改其中的文件' : '') + hint
      return extra ? { message: done.message + extra, warning: true } : done
    }
    switch (target.kind) {
      case 'cli': {
        const workspace = project?.workspace ?? await chooseWorkspace(window)
        if (!workspace) return null
        assertSameAccount()
        const decision = await checkLaunchAccount(id, account, assertSameAccount)
        if (!decision) return null
        if (project?.workspace === null) await project.verify()
        assertSameAccount()
        const result = project?.launch ? await project.launch('open')
          : await deps.operations.run('cli:launch', [target.provider, workspace, 'new'], window) as CliLaunchResult | undefined
        return launched(result, decision.hint)
      }
      case 'codex-desktop': {
        let started = deps.platform === 'darwin' ? await deps.macCodexLaunchTime().catch(() => null) : undefined
        assertSameAccount()
        const decision = await checkLaunchAccount(id, account, assertSameAccount)
        if (!decision) return null
        assertSameAccount()
        let { hint } = decision
        if (started !== undefined) {
          // 确认框前的「没开」不能拿去清掉换号时刚记下的旧进程。
          if (decision.choice) {
            started = await deps.macCodexLaunchTime().catch(() => null)
            assertSameAccount()
          }
          const settings = await inspectMacCodexSettings(started)
          assertSameAccount()
          if (started === 'stopped' || settings === 'current') awaitingMacCodexExit = false
          if (decision.choice === 'replace' && started !== 'stopped') awaitingMacCodexExit = true
          if (awaitingMacCodexExit) return { problem: `账号已换好${hint}。${quitMacCodex}` }
          if (settings === 'outdated') return { problem: `Codex 桌面端仍在运行。${quitMacCodex}` }
          if (settings === 'unknown') hint += `。${macRestartHint}`
        }
        const mode = needsRestart.has(id) ? 'restart' : 'open'
        let result: CliLaunchResult | undefined
        if (project?.launch) result = await project.launch(mode)
        else {
          if (project) {
            await project.verify()
            assertSameAccount()
          }
          await deps.operations.run('desktop:launch-codex', [mode], window)
        }
        // 打开前的观察早于新进程。交给系统以后再看一眼，让后续后台换线能认出这个旧窗口。
        if (started === 'stopped' && !result?.declined && account.isCurrent() && !changing.has('codex')) await inspectMacCodexSettings()
        return launched(result, hint)
      }
      case 'external': {
        const decision = await checkLaunchAccount(id, account, assertSameAccount)
        if (!decision) return null
        assertSameAccount()
        await deps.operations.run('external-clients:launch', [target.tool], window)
        return launched(undefined, decision.hint)
      }
      case 'antigravity': {
        const workspace = target.target === 'cli' ? await chooseWorkspace(window) : undefined
        if (target.target === 'cli' && !workspace) return null
        assertSameAccount()
        const decision = await checkLaunchAccount(id, account, assertSameAccount)
        if (!decision) return null
        assertSameAccount()
        const kept = decision.keptFingerprint ? [decision.keptFingerprint] : []
        if (workspace) {
          await deps.operations.run('antigravity:open-cli', [workspace, ...kept], window)
          return launched(undefined, decision.hint)
        }
        const result = await deps.operations.run('antigravity:open-desktop', kept, window) as AntigravityDesktopLaunchResult
        if (result.closeFirst) throw new Error('Antigravity 正在运行，请先将其关闭，再重新打开。')
        return launched(undefined, decision.hint)
      }
      case 'deepseek-desktop':
      case 'deepseek': {
        // 命令行卡片先就绪时，桌面端可能还在核签名。只等它自己的检测，不等别家工具。
        const desktop = target.kind === 'deepseek' && desktopScan ? await desktopScan.catch(() => null) : facts.deepSeekDesktop
        assertSameAccount()
        if (target.kind === 'deepseek-desktop' || (desktop?.supported && desktop.installed)) {
          if (!deps.deepSeekDesktop) throw new Error('无法检测 DeepSeek 桌面端，请重新打开星芒。')
          await deps.deepSeekDesktop.launch(() => !disposed && account.isCurrent())
          return { message: `已打开 ${agentTools['deepseek-desktop'].name}` }
        }
        if (disposed) return null
        if (!deps.openDeepSeekTerminal) throw new Error('无法打开 DeepSeek 命令行版，请重新打开星芒。')
        const selected = project?.workspace ?? await chooseWorkspace(window)
        if (!selected) return null
        assertSameAccount()
        const workspace = await deps.operations.confirmNewLaunchWorkspace(window, selected)
        if (!workspace) return null
        if (project) await project.verify()
        assertSameAccount()
        await deps.openDeepSeekTerminal(workspace, () => !disposed && account.isCurrent(), project?.verify)
        return done
      }
    }
  }

  async function cancelOwnInstall(toolId: AgentToolId): Promise<InstallCancellationOutcome> {
    const task = tasks.get(toolId)
    // 卡片上的叉还没消失时发出的请求，可能在 Grok 装好后才到。配置账号前安装器已成功返回。
    if (toolId === 'grok') {
      const installed = task
        ? task.kind === 'running' && task.task === 'install' && task.step === 'configure'
        : detectedStatus(toolId, facts).kind === 'installed'
      if (installed) return { cancelled: false, reason: '已经装好了，这次没来得及取消。' }
    }
    const stopped = { cancelled: true, reason: null }
    if (!task || task.kind === 'failed') return stopped
    const { target } = agentTools[toolId]
    if (!task.cancellable) {
      if (target.kind === 'deepseek-desktop' && task.task === 'uninstall') return { cancelled: false, reason: '正在卸载，请稍等。' }
      const writing = (target.kind === 'antigravity' || target.kind === 'deepseek-desktop') && task.step === 'install'
      return { cancelled: false, reason: writing ? '正在安装，请稍等。' : null }
    }
    const owner = aborts.get(toolId)
    let outcome: InstallCancellationOutcome
    if (target.kind === 'antigravity' || target.kind === 'deepseek' || (task.task === 'install' && aborts.has(toolId))) {
      owner?.abort(target.kind === 'antigravity' ? new InstallCancelledError() : undefined)
      outcome = stopped
    } else {
      outcome = await (target.kind === 'cli' ? deps.operations.run('cli:cancel-install', [target.provider], silent)
        : target.kind === 'external' ? deps.operations.run('external-clients:cancel-install', [target.tool], silent)
          : deps.operations.run('desktop:cancel-install-codex', [], silent)) as InstallCancellationOutcome
    }
    // 等系统程序自己返回。只改本轮的显示，不让晚到的取消回执盖住新一轮。
    if (outcome.cancelled && owner && owner === aborts.get(toolId)
      && (target.kind === 'deepseek-desktop' || (task.kind === 'running' && task.step === 'runtime'))) {
      updateTask(toolId, { kind: 'running', step: 'cancelling', percent: null, cancellable: false })
    }
    return outcome
  }

  const unsubscribeInstalls = deps.installs?.subscribe((id, stopped) => {
    // 这一页自己装的，begin 和 updateTask 会说。
    if (sharedRuns.has(id) || deps.installs?.current(id)?.page === 'agents') return
    const progress = homeProgress(id)
    const last = installingAtHome.get(id)
    if (progress) {
      const { target } = agentTools[id]
      if (target.kind === 'cli') delegated.stop(target.provider)
      installingAtHome.set(id, progress)
    } else if (stopped) {
      installingAtHome.delete(id)
      const failure = deps.installs?.failure(id, 'home')
      if (failure) tasks.set(id, failure)
      else if (last && tasks.get(id)?.kind === 'failed') tasks.delete(id)
    } else if (last) {
      // 首页装好了，这一页先看清楚再换掉，免得又闪一下「安装」；这一会儿没有东西可以取消了。没装成、取消了的马上说。
      installingAtHome.set(id, { ...last, cancellable: false })
      void lookAfterChange(id).then(() => {
        if (!homeProgress(id)) installingAtHome.delete(id)
        publishChange()
      })
    }
    publishChange()
  })
  const unsubscribeTools = deps.system.subscribeToolsChanged?.(() => { lookSinceChange = refresh(['system', 'harness', 'config']) })

  return {
    foreground: delegated.foreground,
    stopUninstallChecks: delegated.stopAll,
    async getSnapshot() {
      if (refreshedAt === null || now() - refreshedAt > factsExpireMs) void refresh(allParts)
      return { ok: true, data: snapshot() }
    },
    async recheck(input) {
      const target = input && agentTools[input.toolId].target
      if (target?.kind === 'cli' && unverifiedAfterRemoval.has(target.provider)) {
        // 卸载结果不明时只复查安装，不做账号补配，也不重试安装。
        void refresh(['system'], true)
        return accepted
      }
      for (const [id, task] of tasks) {
        if (task.kind !== 'failed') continue
        // 首页那一次由安装结果决定。重新检测仍没装上时，切回该工具还要看到原来的原因。
        if (deps.installs?.failure(id, 'home')) continue
        tasks.delete(id)
        deps.installs?.clearFailure(id)
      }
      void refresh(allParts, true).then(retryMissingKeys).catch((error) => {
        deps.runtimeLog.exception('config', 'agents.key-retry-failed', error)
      })
      return accepted
    },
    async install({ toolIds }) {
      const idle = toolIds.filter((id) => !isBusy(id))
      // 候选版只能从单独的安装按钮进入。即使批量请求里其他工具都在忙，也不能顺带安装。
      if (toolIds.length === 1 && idle[0] === 'deepseek-desktop') return changeDeepSeekDesktop('install')
      // WorkBuddy 只认客户自己装好的程序。即使旧页面或批量请求带上它，也不能进队再报失败。
      const manual = facts.externals?.some((tool) => tool.tool === 'workbuddy' && !tool.installed && tool.installSupported === false)
      // 装着的不重装；没检测出来的也不装，免得在客户那份旁边又放一份。
      // 重新安装没做完时原来那份还在，点“重试”要接着重装。
      const missing = idle.filter((id) => {
        if (id === 'deepseek-desktop' || (id === 'workbuddy' && manual)) return false
        const { kind } = detectedStatus(id, facts)
        const task = tasks.get(id)
        return kind === 'not-installed' || (kind === 'installed' && task?.kind === 'failed' && task.task === 'install')
      })
      if (missing.length === 0) {
        if (idle.includes('deepseek-desktop')) return refused('NOT_SUPPORTED', '请单独安装 DeepSeek 桌面端。')
        if (manual && idle.includes('workbuddy')) return refused('NOT_SUPPORTED', '请自行安装 WorkBuddy，装好后点「重新检测」。')
        return idle.length === 0
          ? accepted
          : refused('NOT_SUPPORTED', idle.some((id) => detectedStatus(id, facts).kind === 'checking') ? '正在检测工具，请稍后再试。' : '所选工具已安装，或未能确认安装状态。', true)
      }
      const confirm = deps.confirmElevatedInstall
      const waiting = confirm && !elevatedInstallAccepted ? missing.filter((id) => agentTools[id].target.kind === 'cli') : []
      // 桌面软件装在哪跟管理员身份无关，不跟着等。
      for (const id of missing) if (!waiting.includes(id)) startInstall(id, 'install')
      if (!confirm || waiting.length === 0) return accepted
      const account = deps.captureAccount()
      if (!account) return refused('TOOL_BUSY', '正在切换账号，请稍后重试。', true)
      const { sessionRevision } = account.lease
      // 同一次确认只会安装弹框前点过的工具。其余请求不能回“已受理”，否则编程页会一直等。
      const pending = askingElevatedInstall
      if (pending) return pending.sessionRevision === sessionRevision && waiting.every((id) => pending.toolIds.includes(id))
        ? accepted
        : refused('TOOL_BUSY', '请先完成上一次安装确认。', true)
      askingElevatedInstall = { toolIds: waiting, sessionRevision }
      void confirm().then((confirmed) => {
        if (disposed || !account.isCurrent()) return
        if (!confirmed) {
          for (const id of waiting) notify(id, 'problem', '已取消安装')
          return
        }
        elevatedInstallAccepted = true
        for (const id of waiting) if (!isBusy(id)) startInstall(id, 'install')
      }).catch((error) => {
        deps.runtimeLog.exception('maintenance', 'agents.elevated-install-prompt-failed', error)
        if (account.isCurrent()) for (const id of waiting) notify(id, 'problem', '安装未开始，请重试。')
      }).finally(() => { askingElevatedInstall = undefined })
      return accepted
    },
    async cancelInstall({ toolId }) {
      const shared = homeProgress(toolId) || (toolId === 'deepseek' && sharedRuns.has(toolId))
      const outcome = await (shared && deps.installs ? deps.installs.cancel(toolId)
        : installingAtHome.has(toolId) ? { cancelled: false, reason: null } : cancelOwnInstall(toolId))
      return outcome.cancelled ? accepted : refused('NOT_CANCELLABLE', customerSentence(outcome.reason, '安装即将完成，无法取消。'))
    },
    async update({ toolId, targetId }) {
      if (isBusy(toolId)) return accepted
      const status = detectedStatus(toolId, facts)
      if (status.kind !== 'installed') return refused('NOT_SUPPORTED', `请先安装 ${agentTools[toolId].name}。`)
      if (!status.updateVersion) return refused('NOT_SUPPORTED', '当前已是可用的最新版本。')
      const selected = snapshot().tools.find(({ id }) => id === toolId)
      if (selected?.updateRequiresUninstall
        ? !targetId || !selected.locationLabel?.trim() || typeof selected.uninstallExternal !== 'boolean' || targetId !== selected.uninstallTargetId
        : targetId !== undefined) {
        return refused('READ_FAILED', '请在「AI 智能体」重新检测并确认要更新的安装位置。')
      }
      startInstall(toolId, 'update', targetId)
      return accepted
    },
    async reinstall({ toolId }) {
      if (isBusy(toolId)) return accepted
      if (!snapshot().tools.find(({ id }) => id === toolId)?.canReinstall) return refused('NOT_SUPPORTED', '该工具不支持在此重新安装。')
      startInstall(toolId, 'install')
      return accepted
    },
    async uninstall({ toolId, targetId }) {
      if (isBusy(toolId)) return refused('TOOL_BUSY', `${spaced(toolId)}正在处理上一项操作，请稍后再试。`, true)
      const { target } = agentTools[toolId]
      if (target.kind === 'deepseek-desktop') return changeDeepSeekDesktop('uninstall')
      const selected = snapshot().tools.find(({ id }) => id === toolId)
      if (!selected?.canUninstall || (target.kind !== 'cli' && target.kind !== 'codex-desktop')) {
        return refused('NOT_SUPPORTED', '该工具不支持在此卸载，请使用系统的卸载功能。')
      }
      if (targetId !== selected.uninstallTargetId) {
        return refused('READ_FAILED', '工具的安装位置或版本刚刚变过，没有卸载。请核对新的安装位置，重新确认后再卸载。')
      }
      const account = deps.captureAccount()
      if (!account) return refused('READ_FAILED', '请先登录账号。')
      const isCurrent = () => !disposed && account.isCurrent()
      const directory = targetId ? installDirectory(toolId, facts) : null
      begin(toolId, 'uninstall', async () => {
        updateTask(toolId, { kind: 'running', step: 'install' })
        const onDelegated = target.kind === 'cli' ? delegated.beforeLaunch(target.provider, isCurrent, directory ?? undefined) : undefined
        const result = await (target.kind === 'cli'
          ? deps.operations.run('cli:uninstall', targetId ? [target.provider, { targetId }] : [target.provider], silent)
          : deps.operations.run('desktop:uninstall-codex', [], silent)) as ToolUninstallResult
        needsRestart.delete(toolId)
        if (target.kind === 'cli' && result.remainingUnknown) unverifiedAfterRemoval.add(target.provider)
        const partial = describeRemoval(toolId, result)
        if (!isCurrent()) return partial ? 'removed' as const : undefined
        if (result.outcome === 'manual-required') {
          const explanation = partial ? '还有文件需要处理。' : `${spaced(toolId)}未能自动卸载：`
          notify(toolId, 'problem', partial + explanation + customerSentence(result.manualHelp.reason, '请联系客服协助处理。'))
        } else if (result.outcome === 'delegated') {
          onDelegated?.()
          notify(toolId, 'success', '请在打开的窗口中完成卸载。返回星芒后会自动检查是否已卸载。')
          return 'delegated' as const
        } else if (partial) {
          notify(toolId, result.remainingUnknown ? 'problem' : 'success', partial)
        } else notify(toolId, 'success', `${spaced(toolId)}已卸载`)
        if (partial) return 'removed' as const
      }, isCurrent)
      return accepted
    },
    async launch({ toolId, conversationId }) {
      const account = deps.captureAccount()
      if (!account) return refused('READ_FAILED', '请先登录账号。')
      const revision = account.lease.sessionRevision
      const conversation = conversationId === undefined ? {} : { conversationId }
      const origin = { action: 'launch', sessionRevision: revision, ...conversation } as const
      // 同一登录、同一对话的连点共用一次结果，不能让另一段对话接走上一份。
      const pending = opening.get(toolId)
      if (isBusy(toolId) || changing.get(changeKey(toolId)) === 'account' || (!pending && openingConfig(toolId))
        || (pending && (pending.sessionRevision !== revision || pending.conversationId !== conversationId))) {
        return refused('TOOL_BUSY', `${spaced(toolId)}正在处理上一项操作，请稍后再试。`, true)
      }
      if (pending) return accepted
      const window = deps.windowTarget()
      if (!window) return refused('READ_FAILED', '窗口尚未就绪，请重试。', true)
      opening.set(toolId, origin)
      void (async () => {
        try {
          const message = await openTool(toolId, window, account, conversationId)
          if (!account.isCurrent()) return
          if (message === null) return emit(() => ({ type: 'launch-cancelled', toolId, sessionRevision: revision, ...conversation }))
          if ('problem' in message) return notify(toolId, 'problem', message.problem, origin)
          needsRestart.delete(toolId)
          publishChange()
          notify(toolId, 'success', message.message, message.warning ? { ...origin, warning: true } : origin)
        } catch (error) {
          deps.runtimeLog.exception('maintenance', 'agents.launch-failed', error, { tool: toolId })
          const problem = !account.isCurrent()
            ? '账号已更换，请重新打开。'
            : customerSentence(error, `未能打开 ${agentTools[toolId].name}，请重试或联系客服。`)
          notify(toolId, 'problem', problem, origin)
          // 客户可能刚在系统里卸掉了桌面端。马上重看，下一次点就能改开命令行版，不必等五分钟。
          if (toolId === 'deepseek-desktop' || toolId === 'deepseek') void refresh(['deepSeekDesktop'])
        } finally {
          opening.delete(toolId)
        }
      })()
      return accepted
    },
    async switchImageSkillAccount() {
      const skill = deps.operations.imageSkill
      if (!skill || !facts.imageSkillAccount || facts.imageSkillAccount === 'unreadable') {
        return refused('NOT_SUPPORTED', '画图技能的账号状态已变化，请重新检测。')
      }
      if (switchingImageSkill) return refused('TOOL_BUSY', '正在切换画图技能的账号。', true)
      const account = deps.captureAccount()
      if (!account) return refused('READ_FAILED', '请先登录账号。')
      const work = deps.beginAccountWork()
      switchingImageSkill = true
      publishChange()
      try {
        const switched = await work.run(() => skill.switchToCurrent())
        if (account.isCurrent()) await refresh(['imageSkillAccount'])
        if (switched && account.isCurrent() && !facts.imageSkillAccount) return accepted
        return refused('READ_FAILED', '未能确认画图技能已切换，请重新检测后再试。', true)
      } catch {
        return refused('READ_FAILED', '画图技能的账号未能切换，请重新检测。', true)
      } finally {
        work.release()
        switchingImageSkill = false
        if (account.isCurrent()) publishChange()
      }
    },
    async setSource({ toolId, source, onlyIfAnotherAccount }) {
      if (!agentTools[toolId].sources.includes(source)) return refused('NOT_SUPPORTED', '该工具不支持这种账号。')
      const provider = configProvider(toolId)
      return withReadableConfig(provider, () => {
        const retry = toolId === 'workbuddy' && workBuddyUnverified
        if (!onlyIfAnotherAccount && !retry && currentSource(toolId, facts) === source && !(provider && configRepairIssue(facts.config?.providers[provider]))) return unchanged
        return change(toolId, '账号未能切换，请重新检查账号来源。',
          account => changeSource(toolId, source, onlyIfAnotherAccount ? account : undefined), onlyIfAnotherAccount)
      })
    },
    async saveOwnKey({ toolId, ownApiKey }) {
      const provider = configProvider(toolId)
      if (!provider || !agentTools[toolId].sources.includes('customer-own-credential')) return refused('NOT_SUPPORTED', '该工具不支持自有 API Key。')
      return withReadableConfig(provider, () => {
        if (isBusy(toolId) || changing.has(provider) || openingConfig(toolId)) return refused('TOOL_BUSY', `${spaced(toolId)}正在处理上一项操作，请稍后再试。`, true)
        if (detectedStatus(toolId, facts).kind !== 'installed') return refused('NOT_SUPPORTED', `请先安装 ${agentTools[toolId].name}。`)
        // 空的不能往下传：保存那边把空当成“沿用已保存的那把”。
        const key = normalizePastedApiKey(ownApiKey)
        if (!key) return refused('CREDENTIAL_NOT_SAVED', pastedApiKeyFormatMessage)
        if (isMaskedApiKey(key)) return refused('CREDENTIAL_NOT_SAVED', maskedApiKeyMessage)
        return saveOwnKey(toolId, provider, key)
      })
    },
    async listModels({ toolId }) {
      const provider = configProvider(toolId)
      if (!provider || currentSource(toolId, facts) !== 'account') return { ok: true, data: [] }
      try {
        return { ok: true, data: modelsFor(provider, await deps.operations.run('models:list-configured', [provider], silent) as string[]) }
      } catch (error) {
        return refused('READ_FAILED', customerSentence(error, '暂时无法读取可用的模型，请稍后重试。'), true)
      }
    },
    async setModel({ toolId, modelId }) {
      const provider = configProvider(toolId)
      if (!provider || currentSource(toolId, facts) !== 'account') return refused('NOT_SUPPORTED', '使用官方账号或其他密钥时，请在工具中选择模型。')
      const config = facts.config?.providers[provider]
      if (config?.model === modelId && !configRepairIssue(config) && !isBusy(toolId) && !changing.has(provider)) return unchanged
      return change(toolId, '默认模型未能更改，请重新检查模型设置。', async () => {
        // 只换型号：密钥沿用配置里那把，只认当前账号写的、之后没人动过的配置。
        const outcome = await deps.operations.run('account:configure-managed-clis', [{
          providers: [provider], preferredModels: { [provider]: modelId }, keepKeys: [provider],
        }], silent) as { configured: string[]; failed: { message: string }[] }
        if (!outcome.configured.includes(provider)) throw new Error(outcome.failed[0]?.message ?? '')
        return { message: '默认模型已更改' }
      })
    },
    async openLocation({ toolId }) {
      const directory = installDirectory(toolId, facts)
      if (!directory) return refused('NOT_SUPPORTED', '未找到该工具的安装文件夹。')
      try {
        await deps.openDirectory(directory)
        return accepted
      } catch (error) {
        deps.runtimeLog.exception('maintenance', 'agents.open-location-failed', error, { tool: toolId })
        return refused('READ_FAILED', '未能打开安装文件夹，请重试。', true)
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    accountChanged(userChanged) {
      delegated.stopAll()
      for (const [id, task] of tasks) {
        if (task.kind !== 'failed' || !task.actionHint || (!userChanged && task.actionHint !== 'sign-in')) continue
        tasks.delete(id)
        deps.installs?.clearFailure(id)
      }
      if (!userChanged) return
      // 上次安装可能因余额不足停下，这条提示只属于原账号。
      aborts.get('deepseek-desktop')?.abort(new InstallCancelledError())
      if (tasks.get('deepseek-desktop')?.kind === 'failed') tasks.delete('deepseek-desktop')
      deps.installs?.clearFailure('deepseek-desktop')
      facts = { ...facts, externals: undefined, antigravity: undefined, config: undefined, imageSkillAccount: undefined }
      switchingImageSkill = false
      needsRestart.clear()
      workBuddyUnverified = false
      awaitingMacCodexExit = false
      pendingClaudeProcesses = undefined
      keptExpiredKeys.clear()
      connectAfterLogin.add('claudeDesktop')
    },
    accountSettled() {
      // 没人看过这一页就不急着检测，打开页面时再看。
      if (deps.captureAccount() && refreshedAt !== null) void refresh(accountParts)
    },
    imageSkillChanged() {
      if (refreshedAt !== null && deps.captureAccount() && deps.operations.imageSkill) void refresh(['imageSkillAccount'])
    },
    activeCount: () => [...tasks.values()].filter(({ kind }) => kind !== 'failed').length,
    accountBoundCount() {
      // DeepSeek 桌面端交给系统安装以前、命令行版轮到以前，都跟着点它的那个账号走。别的装到哪里都照装。
      const desktop = aborts.has('deepseek-desktop') ? 1 : 0
      return desktop + (tasks.get('deepseek')?.kind === 'waiting' ? 1 : 0)
    },
    dispose() {
      disposed = true
      delegated.stopAll()
      unsubscribeTools?.()
      unsubscribeInstalls?.()
      for (const controller of aborts.values()) controller.abort()
      listeners.clear()
    },
  }
}
