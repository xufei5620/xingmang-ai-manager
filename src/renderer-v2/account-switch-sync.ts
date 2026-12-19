import { accountOrigin, siteIdForOrigin, type AccountSiteId } from './account-context'
import { relaySiteEndpointIdForBaseUrl } from '../../electron/relay-sites'
import { isActiveProviderId, type ActiveProviderId } from '../../electron/catalog'
import { describeRunningTools, type RunningToolsReport } from '../../electron/running-tools'
import { tools } from './registry/tools'
import { errorMessage } from './business-common'
import { accountToolInstalledState, type AccountToolInstallations } from './features/tools/account-bootstrap'
import { isKeyExpiryConfirmationFailure } from './features/tools/key-sync-failure'
import {
  getSourceMarkerStorage,
  readManualSourceMarker,
  writeManualSourceMarker,
  type SourceMarkerStorage,
} from './features/tools/source-marker'
import type { V2Bridge } from './types'

type Provider = Parameters<
  V2Bridge['configureManagedCliKeys']
>[0]['providers'][number]
type Config = Awaited<ReturnType<V2Bridge['getConfig']>>['providers'][Provider]
export type AccountSwitchBridge = Pick<
  V2Bridge,
  'switchSavedAccount' | 'getAccountSession' | 'configureManagedCliKeys'
> & Partial<Pick<V2Bridge, 'inspectRunningTools'>> & {
  getConfig(): Promise<{ providers: AccountSyncContext['configs'] }>
  scanSystem(refresh?: boolean): Promise<AccountToolInstallations>
  getSettings(): Promise<{
    officialProviders?: Provider[]
    relaySiteId?: string
  }>
}
export interface AccountSyncContext extends AccountToolInstallations {
  userId?: number
  configs: Record<
    Provider,
    Pick<
      Config,
      | 'baseUrl'
      | 'hasApiKey'
      | 'matchesRelay'
      | 'model'
      | 'codexAuthMode'
    > & Partial<Pick<Config, 'actualBaseUrl' | 'apiKeyPreview' | 'updatedAt' | 'officialAccountEmail' | 'configurationOwnership' | 'configurationAccountMatched'>>
  >
  officialProviders: readonly Provider[]
  origin: string
}
// 一个站有几条写死的线路（默认线路、备用直连和它留着的别名），用哪条开机时定下。
// 「还是这个站的地址」要按登记过的线路认，只认默认线路的话，选了备用直连以后
// 星芒账号和历史账号互切，勾上的工具一个都换不过去。
function siteRouteUrl(siteId: AccountSiteId, provider: Provider, value: string | undefined): boolean {
  return value !== undefined && relaySiteEndpointIdForBaseUrl(siteId, provider, value) !== null
}
function unchangedPreviousRelay(
  previous: AccountSyncContext,
  current: AccountSyncContext,
  provider: Provider,
): boolean {
  if (sameAccountOrigin(previous.origin, current.origin)) return false
  const previousSiteId = siteIdForOrigin(previous.origin)
  const currentSiteId = siteIdForOrigin(current.origin)
  if (!previousSiteId || !currentSiteId) return false
  const before = previous.configs[provider]
  const after = current.configs[provider]
  const status = accountToolInstalledState(current, provider)
  if (!status.installed || status.detectionFailed || current.officialProviders.includes(provider)
    || after.codexAuthMode === 'chatgpt') return false
  // Only selected, previously known relay configs qualify. The new site's
  // expected URL changes; the actual on-disk address must still be one of the
  // old site's routes, with no observable edits to its credentials/auth.
  if (!before.hasApiKey || !before.matchesRelay || !after.hasApiKey
    || !siteRouteUrl(previousSiteId, provider, before.actualBaseUrl)
    || !siteRouteUrl(previousSiteId, provider, after.actualBaseUrl)
    || !siteRouteUrl(currentSiteId, provider, after.baseUrl)
    || !before.apiKeyPreview || !before.updatedAt) return false
  return (['actualBaseUrl', 'apiKeyPreview', 'updatedAt', 'model', 'codexAuthMode', 'officialAccountEmail'] as const)
    .every((field) => before[field] === after[field])
}
// 「同步到工具」每个工具下面那行小字。能不能勾、默认勾不勾也按它认（SavedAccounts 的
// defaultSyncSelection），所以收成常量，改字时两边一起变。
export const accountSyncAccountReason = '当前账号'
export const accountSyncManualReason = '自己的密钥'
export const accountSyncUnconfirmedReason = '密钥待确认'
export interface AccountSyncCandidate {
  provider: Provider
  name: string
  eligible: boolean
  reason: string
  model: string
}
export interface AccountSwitchSyncResult {
  accountId: string
  userId: number
  origin: string
  configured: Provider[]
  failed: Array<{ provider: Provider; message: string }>
  skipped: Array<{ provider: Provider; message: string }>
  /** 只记这次勾选且确实遇到过期密钥的工具，供密钥页单独确认。 */
  expiryConfirmations?: Array<{ provider: ActiveProviderId; signature: string }>
  /** 写好 Key 的工具里哪些还开着；没写任何工具或检测不可用时缺省。 */
  runningTools?: RunningToolsReport
}
export function sameAccountOrigin(actual: string, expected: string): boolean {
  try {
    const left = new URL(actual)
    const right = new URL(expected)
    return (
      left.protocol === 'https:' &&
      right.protocol === 'https:' &&
      !left.username &&
      !left.password &&
      !right.username &&
      !right.password &&
      left.origin === right.origin
    )
  } catch {
    return false
  }
}
export function accountSyncToolId(context: AccountToolInstallations | null, provider: Provider): Provider | 'codexDesktop' {
  return provider === 'codex' && context?.desktopApps?.codex.installed && !context.clis.codex.installed ? 'codexDesktop' : provider
}
export function accountSyncCandidates(
  context: AccountSyncContext,
  storage: SourceMarkerStorage | null = getSourceMarkerStorage(),
): AccountSyncCandidate[] {
  return tools
    .flatMap((tool) => {
      // Desktop entries share a CLI's provider config and must not be offered
      // as their own sync candidate; isActiveProviderId also narrows tool.id,
      // which the registry types as ActiveProviderId | 'codexDesktop'.
      if (tool.kind !== 'cli' || !isActiveProviderId(tool.id)) return []
      const provider = tool.id
      const config = context.configs[provider]
      const status = accountToolInstalledState(context, provider)
      const toolId = accountSyncToolId(context, provider)
      const official =
        context.officialProviders.includes(provider) ||
        (provider === 'codex' && config.codexAuthMode === 'chatgpt')
      const manual =
        config.hasApiKey &&
        config.matchesRelay &&
        (config.configurationOwnership === 'manual'
          || (config.configurationOwnership !== 'account' && readManualSourceMarker(storage, config.baseUrl, provider)))
      const unconfirmed = (config.configurationOwnership === 'unknown' || config.configurationOwnership === 'changed')
        && config.configurationAccountMatched !== true
      const reason = status.detectionFailed
        ? '尚未完成检测'
        : !status.installed
          ? '尚未安装'
          : official
            ? '官方账号'
            : manual
              ? accountSyncManualReason
              : !config.hasApiKey
                ? '尚未配置密钥'
                : !config.matchesRelay
                  ? '正在使用其他来源的配置'
                  : unconfirmed ? accountSyncUnconfirmedReason : accountSyncAccountReason
      return [
        {
          provider,
          name: tools.find((entry) => entry.id === toolId)?.name ?? tool.name,
          eligible: reason === accountSyncAccountReason || reason === accountSyncManualReason || reason === accountSyncUnconfirmedReason,
          reason,
          model: config.model,
        },
      ]
    })
}
export async function readAccountSyncContext(
  api: Pick<AccountSwitchBridge, 'getConfig' | 'scanSystem' | 'getSettings' | 'getAccountSession'>,
  refresh = false,
): Promise<AccountSyncContext> {
  const [config, system, settings, session] = await Promise.all([
    api.getConfig(),
    api.scanSystem(refresh),
    api.getSettings(),
    api.getAccountSession(),
  ])
  return {
    userId: session.account?.userId,
    configs: config.providers,
    clis: system.clis,
    desktopApps: system.desktopApps,
    officialProviders: settings.officialProviders ?? [],
    origin: accountOrigin(session),
  }
}

async function verifiedSwitchContext(api: AccountSwitchBridge, target: Pick<AccountSwitchSyncResult, 'userId' | 'origin'>) {
  const fresh = await readAccountSyncContext(api, true)
  const active = await api.getAccountSession()
  if (!active.authenticated || active.account?.userId !== target.userId || !sameAccountOrigin(accountOrigin(active), target.origin)
    || fresh.userId !== target.userId || !sameAccountOrigin(fresh.origin, target.origin))
    throw new Error('账号状态已变化，已停止同步工具密钥。')
  return fresh
}

// 跨站切换时原工具可能仍指向上一个站。只允许继续刚才那次明确勾选，不能覆盖等待期间换上的配置。
function switchConfigSignature(context: AccountSyncContext, provider: Provider, storage: SourceMarkerStorage | null) {
  const config = context.configs[provider]
  return JSON.stringify([
    config.baseUrl, config.actualBaseUrl, config.hasApiKey, config.matchesRelay, config.apiKeyPreview, config.updatedAt,
    config.model, config.codexAuthMode, config.officialAccountEmail, config.configurationOwnership,
    config.configurationAccountMatched, readManualSourceMarker(storage, config.baseUrl, provider),
  ])
}

async function configureSelectedTool(
  api: AccountSwitchBridge, fresh: AccountSyncContext, provider: Provider, storage: SourceMarkerStorage | null,
  confirmExpiredReplacement = false,
) {
  const model = fresh.configs[provider].model.trim()
  const outcome = await api.configureManagedCliKeys({
    providers: [provider],
    preferredModels: model ? { [provider]: model } : {},
    intent: 'explicit',
    ...(confirmExpiredReplacement ? { confirmExpiredReplacement } : {}),
  })
  if (!outcome.configured.includes(provider))
    throw new Error(outcome.failed.find((entry) => entry.provider === provider)?.message ?? '未收到配置完成结果，请重新检测')
  writeManualSourceMarker(storage, fresh.configs[provider].baseUrl, provider, false)
}

export async function confirmSwitchedAccountKey(
  api: AccountSwitchBridge, result: AccountSwitchSyncResult, provider: Provider, current: () => boolean,
  storage: SourceMarkerStorage | null = getSourceMarkerStorage(),
): Promise<AccountSwitchSyncResult> {
  const pending = result.expiryConfirmations?.find((item) => item.provider === provider)
  if (!pending) throw new Error('这个工具没有待确认的密钥。')
  const fresh = await verifiedSwitchContext(api, result)
  const status = accountToolInstalledState(fresh, provider)
  if (!current() || !status.installed || status.detectionFailed || fresh.officialProviders.includes(provider)
    || fresh.configs[provider].codexAuthMode === 'chatgpt' || switchConfigSignature(fresh, provider, storage) !== pending.signature)
    throw new Error('账号或工具配置已变化，请重新检测后再确认。')
  await configureSelectedTool(api, fresh, provider, storage, true)
  return {
    ...result,
    configured: [...result.configured, provider],
    failed: result.failed.filter((entry) => entry.provider !== provider),
    expiryConfirmations: result.expiryConfirmations?.filter((entry) => entry.provider !== provider),
  }
}

export async function switchAccountWithOptionalSync(
  api: AccountSwitchBridge,
  target: { id: string; userId: number; origin: string },
  selected: readonly Provider[],
  context: AccountSyncContext | null,
  activeOrigin: string,
  storage: SourceMarkerStorage | null = getSourceMarkerStorage(),
): Promise<AccountSwitchSyncResult> {
  if (!siteIdForOrigin(target.origin))
    throw new Error('该账号记录暂时无法使用，请重新登录。')
  const requested = [...new Set(selected)]
  if (requested.length && !context)
    throw new Error('工具状态尚未读取，请重新检测后再选择同步。')
  if (
    requested.length &&
    context &&
    !sameAccountOrigin(context.origin, activeOrigin)
  )
    throw new Error('当前账号已变化，请重新检测工具后再选择同步。')
  const original = context ? accountSyncCandidates(context, storage) : []
  const originalContext = context ? { ...context, configs: Object.fromEntries(Object.entries(context.configs).map(([provider, config]) => [provider, { ...config }])) as AccountSyncContext['configs'] } : null
  const manualBefore = new Map(original.map((item) => [item.provider, context ? readManualSourceMarker(storage, context.configs[item.provider].baseUrl, item.provider) : false]))
  const approved = requested.filter((id) =>
    original.some((item) => item.provider === id && item.eligible),
  )
  const session = await api.switchSavedAccount(target.id)
  if (!session.authenticated || session.account?.userId !== target.userId || !sameAccountOrigin(accountOrigin(session), target.origin))
    throw new Error('账号切换结果需要确认，工具配置尚未修改。')
  const result: AccountSwitchSyncResult = {
    accountId: target.id,
    userId: target.userId,
    origin: target.origin,
    configured: [],
    failed: [],
    skipped: requested
      .filter((id) => !approved.includes(id))
      .map((provider) => ({ provider, message: '未满足同步条件，保持原配置' })),
  }
  if (!approved.length) return result
  try {
    const fresh = await verifiedSwitchContext(api, target)
    const candidates = accountSyncCandidates(fresh, storage)
    const allowed = approved.filter((id) =>
      candidates.some((item) => item.provider === id && item.eligible)
      || Boolean(originalContext && unchangedPreviousRelay(originalContext, fresh, id)
        && manualBefore.get(id) === readManualSourceMarker(storage, originalContext.configs[id].baseUrl, id)),
    )
    for (const provider of approved.filter((id) => !allowed.includes(id)))
      result.skipped.push({
        provider,
        message: `${candidates.find((item) => item.provider === provider)?.reason ?? '当前状态不可用'}，保持原配置`,
      })
    if (!allowed.length) return result
    for (const provider of allowed) {
      const active = await api.getAccountSession()
      if (!active.authenticated || active.account?.userId !== target.userId
        || !sameAccountOrigin(accountOrigin(active), target.origin)) {
        throw new Error('账号状态已变化，已停止同步工具密钥。')
      }
      const signature = switchConfigSignature(fresh, provider, storage)
      try {
        await configureSelectedTool(api, fresh, provider, storage)
        result.configured.push(provider)
      } catch (error) {
        const message = errorMessage(error)
        result.failed.push({ provider, message })
        if (isActiveProviderId(provider) && isKeyExpiryConfirmationFailure(message))
          (result.expiryConfirmations ??= []).push({ provider, signature })
      }
    }
  } catch (error) {
    result.failed.push(...approved
      .filter(
        (provider) =>
          !result.configured.includes(provider) &&
          !result.failed.some((entry) => entry.provider === provider) &&
          !result.skipped.some((entry) => entry.provider === provider),
      )
      .map((provider) => ({ provider, message: errorMessage(error) })))
  }
  if (result.configured.length) result.runningTools = await inspectRunningAfterSwitch(api, result.configured)
  return result
}

/**
 * 已经开着的工具只在启动时读一次配置，换了 Key 也还在用旧账号扣费。只问刚写了
 * Key 的那几个；问不出来就当「看不出来」，提示改成「如果还开着」，不让切换失败。
 */
async function inspectRunningAfterSwitch(
  api: Pick<AccountSwitchBridge, 'inspectRunningTools'>,
  configured: readonly Provider[],
): Promise<RunningToolsReport | undefined> {
  if (!api.inspectRunningTools) return undefined
  try {
    return await api.inspectRunningTools([...configured])
  } catch {
    return { running: [], unknown: [...configured], codexDesktopRunning: configured.includes('codex') ? null : false, canRestartCodexDesktop: false }
  }
}

export function accountSwitchRestartHint(result: AccountSwitchSyncResult): string {
  return result.runningTools ? describeRunningTools(result.runningTools, 'account') : ''
}

/**
 * 这次切换还有要用户看的：有工具没同步好、勾了却被跳过，或有写了新 Key 的工具还开着。
 * 跳过的原因只写在切换框里，框一关用户就看不到那个工具还连着旧账号（#545）。
 */
export function accountSwitchNeedsAttention(result: AccountSwitchSyncResult): boolean {
  return result.failed.length > 0 || result.skipped.length > 0 || accountSwitchRestartHint(result) !== ''
}

const previousResults = new Map<string, AccountSwitchSyncResult>()
function resultKey(origin: string, userId: number) {
  return `${origin}:${userId}`
}
export function preserveAccountSwitchResult(result: AccountSwitchSyncResult) {
  // 历史只供切换框显示。确认时用的配置摘要和勾选依据只留在当前会话。
  const summary = { ...result }
  delete summary.expiryConfirmations
  previousResults.set(resultKey(result.origin, result.userId), summary)
  if (previousResults.size > 16)
    previousResults.delete(previousResults.keys().next().value!)
}
export function previousAccountSwitchResult(origin: string, userId: number) {
  return previousResults.get(resultKey(origin, userId)) ?? null
}
