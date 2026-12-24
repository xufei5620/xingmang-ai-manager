import type {
  AccountSessionState, AppConfigSummary, AppSettingsV2, ExternalClientStatus, ProviderId, SystemSnapshot, XingmangApi,
} from '../../../../electron/ipc-contract'
import { activeProviderIds, isActiveProviderId } from '../../../../electron/catalog'
import { relayProviderBaseUrlEquals } from '../../../../electron/relay-sites'
import { accountBootstrapPlan, accountToolInstalledState, bootstrapAccountTools, type AccountBootstrapBridge } from '../../../../src/renderer-v2/features/tools/account-bootstrap'
import { isAccountNotEnabledFailure, isKeyExpiryConfirmationFailure } from '../../../../src/renderer-v2/features/tools/key-sync-failure'
import { providerFor, type ToolId } from '../../../../src/renderer-v2/features/tools/model'
import { autoConnectExternalClient, externalAutoConnectAttemptKey, type ExternalAutoConnectBridge } from '../../../../src/renderer-v2/features/tools/external-client-auto-connect'
import { clientConnections } from '../../../../src/renderer-v2/registry/clients'
import { tools } from '../../../../src/renderer-v2/registry/tools'
import { borrowableConfig, cliSource, connectIdentity, externalEligible, ready, targetMatches } from './policy'

export type ConnectApi = Pick<XingmangApi, keyof AccountBootstrapBridge | keyof ExternalAutoConnectBridge
  | 'scanExternalClients' | 'inspectAntigravity' | 'onAccountSessionChanged'>
export type ConnectCause = ToolId | 'login' | 'restore' | 'claudeDesktop' | 'workbuddy' | 'antigravity'

interface Result {
  connected: string[]
  warnings: string[]
}

type Identity = NonNullable<ReturnType<typeof connectIdentity>>

interface Run extends Identity {
  api: ConnectApi
  cause: ConnectCause
  result: Result
  current: () => boolean
  confirm: () => Promise<AccountSessionState>
}

interface Inventory {
  config: AppConfigSummary
  settings: AppSettingsV2
  system: SystemSnapshot
}

function warning(message: string): Result {
  return { connected: [], warnings: [message] }
}

function keyFailureNotice(name: string, message: string): string | null {
  if (isKeyExpiryConfirmationFailure(message)) return `${name} 原密钥已到期，请先确认是否更换。`
  if (isAccountNotEnabledFailure(message)) return `当前账号尚未开通 ${name}，请联系客服。`
  return null
}

function installed(system: SystemSnapshot, provider: ProviderId): boolean {
  if (system.cachedAt) return false
  const desktop = system.desktopApps?.codex
  const cli = system.clis[provider]
  const desktopReady = provider === 'codex' && desktop?.installed && !desktop.detectionFailed
  return Boolean(desktopReady || (cli.installed && !cli.detectionFailed))
}

function cliName(provider: ToolId, system?: SystemSnapshot) {
  if (provider === 'codex' && system?.desktopApps?.codex.installed) return system.clis.codex.installed ? 'Codex CLI 和桌面端' : 'Codex 桌面端'
  return tools.find((tool) => tool.id === provider)?.name ?? provider
}

async function inventory(api: ConnectApi): Promise<Inventory> {
  const [config, settings, system] = await Promise.all([api.getConfig(), api.getSettings(), api.scanSystem()])
  return { config, settings, system }
}

// Codex shares configuration, but an explicit selection requires that exact application to be installed.
function selectedCliInstallIssue(system: SystemSnapshot, tool: ToolId): string | null {
  const status = tool === 'codexDesktop' ? system.desktopApps?.codex : system.clis[tool]
  if (system.cachedAt || !status || status.detectionFailed || status.detectionError || status.unrecognizedInstall
    || (tool !== 'codexDesktop' && system.clis[tool].retired)) {
    return `${cliName(tool)} 安装状态尚未确认，请重试。`
  }
  return status.installed === true ? null : `尚未检测到 ${cliName(tool)}，请安装后重试。`
}

export function selectedCliAction(
  { config, settings, system }: Inventory, site: Identity['site'], tool: ToolId,
): 'configure' | 'route' | Result {
  const issue = selectedCliInstallIssue(system, tool)
  if (issue) return warning(issue)
  const name = cliName(tool)
  const provider = providerFor(tool)
  const current = config.providers[provider]
  const source = cliSource(config, settings, site, provider)
  if (source === 'uncertain' || !current.configurationOwnership) return warning(`${name} 配置归属或线路尚未确认，请重试。`)
  if (source === 'preserve' || current.configurationKeyReplaced) return warning(`${name} 已保留原有账号或自定义配置。`)
  if (source === 'empty') return 'configure'
  if (ready(config, settings, site, provider)) return { connected: [name], warnings: [] }
  if (!current.model.trim()) {
    return current.configurationAccountMatched === true ? 'configure' : warning(`${name} 已保留所选密钥，请手动选择模型。`)
  }
  // Only migrate a settled route that the original restore policy would change. Keep the customer's exact key and model.
  const plan = accountBootstrapPlan(system, config, settings, 'restore', null)
  return plan.targets.includes(provider) ? 'route' : warning(`${name} 已保留原有配置，请确认线路后重试。`)
}

async function connectSelectedCli({ api, site, confirm, current: valid }: Run, tool: ToolId): Promise<Result> {
  const name = cliName(tool)
  const provider = providerFor(tool)
  const first = await inventory(api)
  await confirm()
  const action = selectedCliAction(first, site, tool)
  if (typeof action !== 'string') return action

  // Recheck before writing. A concurrent edit must not turn the planned operation into a different kind of write.
  const latest = await inventory(api)
  await confirm()
  const next = selectedCliAction(latest, site, tool)
  if (typeof next !== 'string') return next
  const before = first.config.providers[provider]
  const current = latest.config.providers[provider]
  if (action !== next || before.configurationOwnership !== current.configurationOwnership
    || before.updatedAt !== current.updatedAt || before.model !== current.model || before.dataDirectory !== current.dataDirectory
    || before.baseUrl !== current.baseUrl || before.actualBaseUrl !== current.actualBaseUrl) {
    return warning(`${name} 配置已变化，已保留现状，请重试。`)
  }
  // The full bootstrap also provisions other tools and syncs skills. The automatic save can provision the requested CLI itself.
  if (!valid()) throw new Error('连接请求已失效')
  const saved = await api.configureManagedCliKeys({
    providers: [provider],
    preferredModels: action === 'route' ? { [provider]: current.model } : {},
    ...(action === 'route' ? { keepKeys: [provider] } : {}),
  })
  await confirm()
  const failure = saved.failed.find((entry) => entry.provider === provider)
  if (failure || !saved.configured.includes(provider)) {
    return warning(keyFailureNotice(name, failure?.message ?? '') ?? `${name} 配置未完成，请稍后重试。`)
  }

  const verified = await inventory(api)
  await confirm()
  const issue = selectedCliInstallIssue(verified.system, tool)
  if (issue) return warning(issue)
  if (!ready(verified.config, verified.settings, site, provider)
    || (action === 'route' && verified.config.providers[provider].model !== current.model)) {
    return warning(`${name} 未能确认当前账号、线路和模型，请重试。`)
  }
  return { connected: [name], warnings: [] }
}

async function connectCli(run: Run, prepareForWorkBuddy: boolean) {
  const { api, id, site, result, confirm } = run
  const first = await inventory(api)
  await confirm()
  if (first.config.ownershipPending || first.system.cachedAt || (first.settings.relaySiteId ?? site) !== site) {
    result.warnings.push('尚未确认安装状态或配置归属，本次未自动配置命令行工具。')
    return
  }
  const candidates = activeProviderIds.filter((provider) => {
    const name = cliName(provider, first.system)
    if (!installed(first.system, provider)) {
      if (accountToolInstalledState(first.system, provider).detectionFailed) result.warnings.push(`${name} 安装状态尚未确认。`)
      return false
    }
    const source = cliSource(first.config, first.settings, site, provider)
    if (source === 'empty' || source === 'account') return true
    result.warnings.push(source === 'preserve' ? `${name} 已保留原有账号或自定义配置。` : `${name} 配置或线路尚未确认，未改动。`)
    return false
  })
  if (!candidates.length && !prepareForWorkBuddy) return

  let sync: Awaited<ReturnType<ConnectApi['syncManagedCliKeys']>> | undefined
  const bridge: AccountBootstrapBridge = {
    getAccountSession: confirm,
    getConfig: () => api.getConfig(),
    getSettings: () => api.getSettings(),
    scanSystem: () => api.scanSystem(),
    async syncManagedCliKeys() {
      await confirm()
      if (!run.current()) throw new Error('连接请求已失效')
      sync = await api.syncManagedCliKeys()
      return sync
    },
    async configureManagedCliKeys(input) {
      // Re-read after the server round trip. A customer may have installed, removed or configured a tool in the meantime.
      const { config, settings, system } = await inventory(api)
      const keepKeys: ProviderId[] = []
      const preferredModels: Partial<Record<ProviderId, string>> = {}
      const providers = input.providers.filter((provider) => {
        if (!isActiveProviderId(provider) || !candidates.includes(provider) || !installed(system, provider)
          || !sync || sync.failed.some((failure) => failure.provider === provider)) return false
        const before = first.config.providers[provider]
        const current = config.providers[provider]
        const source = cliSource(config, settings, site, provider)
        if (source !== cliSource(first.config, first.settings, site, provider) || current.model !== before.model
          || current.updatedAt !== before.updatedAt || current.actualBaseUrl !== before.actualBaseUrl) return false
        if (source === 'empty') return true
        if (source !== 'account') return false
        // The normal provisioning path falls back to a different model if the preferred one disappears.
        // Only the route-only path requires the exact previous model and reuses the customer's selection.
        if (!current.model.trim()) return current.configurationAccountMatched === true
        if (current.configurationKeyReplaced || sync.regrouped?.includes(provider)
          || relayProviderBaseUrlEquals(current.actualBaseUrl, current.baseUrl)) return false
        keepKeys.push(provider)
        preferredModels[provider] = current.model
        return true
      })
      await confirm()
      if (!providers.length) return { configured: [], failed: [] }
      if (!run.current()) throw new Error('连接请求已失效')
      return api.configureManagedCliKeys({ providers, preferredModels, ...(keepKeys.length ? { keepKeys } : {}) })
    },
  }
  // Restore mode also protects an existing, healthy selection during a fresh login.
  const outcome = await bootstrapAccountTools(bridge, id, undefined, 'restore', candidates, null, false, site)
  if (!sync || sync.storageWarning) result.warnings.push(!sync ? '未能同步账号密钥，请稍后重试。' : '账号密钥未能保存到本机缓存。')
  if (!candidates.length) return
  const [config, settings] = await Promise.all([api.getConfig(), api.getSettings()])
  await confirm()
  for (const provider of candidates) {
    const name = cliName(provider, first.system)
    const skipped = outcome.skipped.find((entry) => entry.provider === provider)
    const verified = outcome.configured.includes(provider) || skipped?.reason === 'configured'
    if (sync && verified && !outcome.keyChangeFailed?.some((entry) => entry.provider === provider) && ready(config, settings, site, provider)) {
      result.connected.push(name)
    } else if (outcome.expiryConfirmations?.includes(provider)) {
      result.warnings.push(`${name} 原密钥已到期，请先确认是否更换。`)
    } else {
      result.warnings.push(`${name} 未能确认当前账号、线路和模型，请检查工具配置。`)
    }
  }
}

async function connectExternal(run: Run, status: ExternalClientStatus, name: string) {
  const { api, confirm, current, scope, site, result } = run
  if (status.tool === 'opencode') return
  const tool = status.tool
  const attempt = externalAutoConnectAttemptKey(scope, status)
  const targetProvider = tool === 'claudeDesktop' ? 'claude' : 'codex'
  let inspected: AppConfigSummary | undefined
  let noAccountKeys = false
  async function checkTarget() {
    const [statuses, config, settings] = await Promise.all([api.scanExternalClients(true), api.getConfig(), api.getSettings()])
    const fresh = statuses.find((entry) => entry.tool === tool)
    if (!fresh || !externalEligible(fresh, tool) || externalAutoConnectAttemptKey(scope, fresh) !== attempt
      || config.ownershipPending || !targetMatches(settings, site, targetProvider, config.providers[targetProvider])) throw new Error('配置已变化')
    await confirm()
    return { config, settings }
  }
  const bridge: ExternalAutoConnectBridge = {
    async getConfig() {
      const [config, settings] = await Promise.all([api.getConfig(), api.getSettings()])
      if (config.ownershipPending || !targetMatches(settings, site, targetProvider, config.providers[targetProvider])) throw new Error('线路尚未确认')
      inspected = borrowableConfig(config, settings, site)
      return inspected
    },
    async getAccountKeys(query) {
      const page = await api.getAccountKeys(query)
      noAccountKeys = query.page === 1 && page.page === 1 && page.total === 0 && page.keys.length === 0
      return page
    },
    getAccountUsableGroups: () => api.getAccountUsableGroups(),
    getAccountKeyOptions: (provider) => api.getAccountKeyOptions(provider),
    async listConfiguredModels(provider) {
      await confirm()
      return api.listConfiguredModels(provider)
    },
    async listAccountKeyModels(keyId) {
      await confirm()
      return api.listAccountKeyModels(keyId)
    },
    async configureExternalTool(target, input) {
      if (target !== tool || !input.automatic || input.credential.kind === 'manual') throw new Error('配置请求无效')
      const { config, settings } = await checkTarget()
      if (input.credential.kind === 'configured') {
        const provider = input.credential.provider
        const before = inspected?.providers[provider]
        const latest = config.providers[provider]
        if (!before?.hasApiKey || !ready(config, settings, site, provider) || latest.updatedAt !== before.updatedAt
          || latest.model !== before.model || latest.actualBaseUrl !== before.actualBaseUrl) throw new Error('密钥来源已变化')
      }
      if (!current()) throw new Error('账号已变化')
      const saved = await api.configureExternalTool(tool, input)
      const check = saved.connection
      if (saved.tool !== tool || saved.outcome !== 'configured' || saved.model !== input.model || !saved.connectionVerified
        || !check?.ok || check.tool !== tool || check.siteId !== site || !check.installed) return { ...saved, connection: null }
      return saved
    },
  }
  await confirm()
  let outcome = await autoConnectExternalClient(bridge, status, current)
  // Only a verified empty account and an explicit desktop request permit provisioning.
  // Never fall back to an all-tool sync or write Claude Code just to obtain a desktop credential.
  if (run.cause === 'claudeDesktop' && noAccountKeys && outcome.kind === 'skipped' && outcome.reason === 'no-key') {
    const retry = 'Claude Desktop 未能准备当前账号的密钥，请稍后重试。无需先安装 Claude Code。'
    try {
      await checkTarget()
      if (!current()) throw new Error('账号已变化')
      const keys = await api.syncManagedCliKeys({ target: 'claudeDesktop', siteId: site, userId: run.id })
      await confirm()
      if (keys.failed.length || keys.ready.length !== 1 || keys.ready[0].provider !== 'claude') {
        const failure = keys.failed.find((entry) => entry.provider === 'claude')
        result.warnings.push(keyFailureNotice(name, failure?.message ?? '') ?? retry)
        return
      }
      await checkTarget()
      if (!current()) throw new Error('账号已变化')
      outcome = await autoConnectExternalClient(bridge, status, current)
    } catch {
      result.warnings.push(retry)
      return
    }
  }
  await confirm()
  if (outcome.kind === 'connected' && outcome.verified) result.connected.push(name)
  else if (outcome.kind === 'connected') result.warnings.push(`${name} 已提交配置，但连接自检未通过。`)
  else if (outcome.kind === 'skipped' && outcome.reason === 'no-key' && tool === 'claudeDesktop') {
    result.warnings.push(noAccountKeys && run.cause === 'login'
      ? '请点击 Claude Desktop 的「接入当前账号」准备密钥，无需先安装 Claude Code。'
      : 'Claude Desktop 暂未找到可用的账号密钥，请稍后重试。无需先安装 Claude Code。')
  } else if (outcome.kind === 'skipped' && outcome.reason === 'no-key') result.warnings.push(`${name} 没有可自动使用的账号密钥。`)
  else if (outcome.kind === 'skipped' && outcome.reason === 'no-model') result.warnings.push(`${name} 无法确定可用模型，请手动选择。`)
  else result.warnings.push(`${name} 无法确认自动连接结果，请检查工具配置。`)
}

async function inspectDesktop(run: Run) {
  const status = await run.api.inspectAntigravity()
  await run.confirm()
  // Install/open and route following are owned by the main process. Selecting a source here would override Google login.
  if (!status.supported || !status.desktopInstalled) {
    if (run.cause === 'antigravity') run.result.warnings.push('尚未确认 Antigravity 桌面端已安装。')
  } else if (status.official) run.result.warnings.push('Antigravity 已保留 Google 账号。')
  else if (status.configured) run.result.connected.push('Antigravity')
  else run.result.warnings.push('Antigravity 尚未连接当前账号，打开时会重试。')
}

async function runConnection(run: Run): Promise<Result> {
  const { api, cause, confirm, result } = run
  await confirm()
  if (isActiveProviderId(cause) || cause === 'codexDesktop') return connectSelectedCli(run, cause)
  const all = cause === 'login' || cause === 'restore'
  const clients = clientConnections.filter(({ id }) => all || id === cause)
  const statuses = clients.length ? await api.scanExternalClients(true).catch(() => null) : []
  if (!statuses) result.warnings.push('未能检测桌面客户端，请稍后重试。')
  const pending: { status: ExternalClientStatus; name: string }[] = []
  for (const { id, name } of clients) {
    if (!statuses) break
    const status = statuses.find((entry) => entry.tool === id)
    if (!status || status.cachedAt || status.detectionError || !status.installed) {
      if (!all || status?.cachedAt || status?.detectionError) result.warnings.push(`尚未确认 ${name} 已安装。`)
    } else if (status.configured && status.configurationReady !== false && status.model?.trim() && status.configurationSource === 'xingmang' && !status.configurationError
      && !status.routePending && !status.keyPending && !status.officialAccount && !status.ccSwitchProfile) {
      result.connected.push(name)
    } else if (cause === 'restore' && id === 'claudeDesktop' && externalEligible(status, id)) {
      // Claude Desktop probes billable messages on first save. Match the original install/login-only policy.
      result.warnings.push('Claude Desktop 尚未连接，主动登录后可自动配置。')
    } else if (externalEligible(status, id)) {
      pending.push({ status, name })
    } else if (status.routePending || status.keyPending) {
      result.warnings.push(`${name} 仍在等待更新连接设置，请退出该客户端后重试。`)
    } else if (status.configurationError) {
      result.warnings.push(`${name} 配置无法读取，未改动。`)
    } else {
      result.warnings.push(status.running && id === 'claudeDesktop' ? '请退出 Claude Desktop 后重新连接。' : `${name} 未自动连接，已保留原有配置。`)
    }
  }
  if (all) {
    const prepareForWorkBuddy = pending.some(({ status }) => status.tool === 'workbuddy')
    await connectCli(run, prepareForWorkBuddy).catch(() => { result.warnings.push('未能完成工具配置检查，请稍后重试。') })
  }
  for (const { status, name } of pending) await connectExternal(run, status, name)
  if (all || cause === 'antigravity') {
    await confirm()
    await inspectDesktop(run).catch(() => { result.warnings.push('未能确认 Antigravity 的连接状态。') })
  }
  await confirm()
  return result
}

interface Pending {
  key: string
  current: () => boolean
  promise: Promise<Result>
}

const queues = new WeakMap<ConnectApi, Set<Pending>>()

export async function connectAccountTools(
  api: ConnectApi, session: AccountSessionState, cause: ConnectCause, current: () => boolean = () => true,
): Promise<Result> {
  const expired = () => warning('连接请求已失效，请重试。')
  if (!current()) return expired()
  const owner = connectIdentity(session)
  if (!owner) return warning('尚未确认登录账号，请登录后再连接工具。')
  const key = `${owner.scope}:${cause}`
  const queue = queues.get(api) ?? new Set<Pending>()
  const duplicate = [...queue].find((item) => item.key === key && item.current())
  if (duplicate) {
    const result = await duplicate.promise
    return current() ? result : expired()
  }

  // Start observing before joining the queue. Logging out and back in under the same ID must invalidate queued work too.
  let active = true
  const valid = () => active && current()
  const observe = (next: AccountSessionState) => {
    if (connectIdentity(next)?.scope !== owner.scope) active = false
  }
  const confirm = async () => {
    if (!valid()) throw new Error('连接请求已失效')
    const next = await api.getAccountSession()
    observe(next)
    if (!valid()) throw new Error('连接请求已失效')
    return next
  }
  let unsubscribe: () => void
  try { unsubscribe = api.onAccountSessionChanged(observe) }
  catch { return warning('无法确认账号状态，已停止自动配置。') }
  const previous = [...queue].at(-1)?.promise
  const promise = Promise.resolve(previous).then(() => runConnection({ ...owner, api, cause, current: valid, confirm, result: { connected: [], warnings: [] } }))
    .then((result) => valid() ? result : expired())
    .catch(() => {
      if (!active) return warning('账号已变化，已停止本次自动配置。')
      return current() ? warning('无法确认工具连接状态，请稍后重试。') : expired()
    })
    .finally(() => {
      queue.delete(item)
      if (!queue.size) queues.delete(api)
      try { unsubscribe() } catch { /* The panel may already have been disposed. */ }
    })
  const item: Pending = { key, current: valid, promise }
  queue.add(item)
  queues.set(api, queue)
  return promise
}
