import { cliCatalog, type ProviderId } from './catalog'
import { configWriteBlockerReasons, type ConfigWriteBlocker } from './config-write-blocker'
import type { ConnectionCheckLayer, ConnectionCheckResult } from './connection-check'
import { networkFailureMessages } from './network-failure'
import { describeRunningTools, type RunningToolsReport } from './running-tools'
import { uiPageNames } from './ui-page-names'

/**
 * 一键切换账号来源（首页工具行「切到当前账号 / 切回官方账号」）。
 *
 * 用户是小白，这里替他把整条链路走完：先进备份页的备份（backups.ts 现有格式，
 * reason 'pre-save'），再写配置（切到当前账号时顺带挪开会抢道的官方凭据），再
 * 用现有连接自检确认能用；自检明确说配置不对时整体恢复到切换前（I9 的第二层：
 * 单次写入的两阶段提交之外，跨文件、跨步骤的回滚靠这份备份）。
 *
 * 这里只编排，不碰文件：每一步都由调用方注入，便于在测试里逐步打断。
 */
export type AccountSourceTarget = 'account' | 'official'

/** 配置已经另存过时，来源标记和官方凭据也不能再按旧备份写回。 */
export class AccountSourceConfigChangedError extends Error {
  constructor() {
    super('工具配置在切换后发生变化，已保留现有配置，未自动恢复。请重新检测。')
  }
}

export class GrokWriteUnconfirmedError extends Error {
  constructor() {
    super('Grok 配置已写入，但暂时无法确认，请重新检测。')
  }
}

export interface AccountSourceSwitchResult {
  provider: ProviderId
  target: AccountSourceTarget
  /** 切换前那份备份；备份页里能找到它。 */
  backupId: string
  /** 切到当前账号且连接自检通过。切回官方时恒为 false（官方账号不替用户发请求）。 */
  verified: boolean
  /** 切回官方后这台电脑上还没有官方登录，要用户自己在工具里登录一次。 */
  loginRequired: boolean
  /** 直接上屏的一句中文。 */
  message: string
  /**
   * 切完之后哪些工具还开着（界面据此决定给不给「帮我重开」）。缺省 = 没有检测，
   * 提示按旧行为无条件带上「关掉重开」。
   */
  runningTools?: RunningToolsReport
  /**
   * 切回官方以后 Claude Code 还是「不逐条确认就执行」、这台电脑上又没问过（Fable 复查第一轮 3）：界面接着问客户一次。
   * 由 ipc/handlers/config.ts 在切完以后补上；缺省 = 不用问。
   */
  askCommandConfirmation?: boolean
}

export interface AccountSourceSwitchDependencies {
  /** 只读检查这次要写的配置。没有确定的阻碍时仍走完整的备份、写入和恢复流程。 */
  configWriteBlocker?(provider: ProviderId, target: AccountSourceTarget): ConfigWriteBlocker | null
  /** 没有明确的写入边界时照旧从备份恢复，包括写入中途才遇上只读的情况。 */
  writeStarted?(): boolean
  /** 切换前 CLI 是否选的是官方账号（决定回滚时把记号恢复成什么）。 */
  wasOfficial(provider: ProviderId): boolean
  createBackup(provider: ProviderId): { id: string }
  /** 恢复切换前那份备份，并把恢复出来的配置登记好来源。 */
  restoreBackup(id: string): void | Promise<void>
  /** 用当前账号的专属 Key 写配置；失败抛错。挪开官方凭据在写入里一并完成。 */
  writeAccountConfig(provider: ProviderId): Promise<void>
  writeOfficialConfig(provider: ProviderId): Promise<void>
  setOfficialPreference(provider: ProviderId, official: boolean): Promise<void>
  /** 把写入当前账号时挪开的官方凭据放回原处。 */
  restoreOfficialCredentials(provider: ProviderId): Promise<void>
  checkConnection(provider: ProviderId): Promise<ConnectionCheckResult>
  officialLoginPresent(provider: ProviderId): boolean | null
  /**
   * 写完配置后看这个工具（Codex 连同桌面端）还开没开着，只对开着的提醒重开。
   * 可选 = 旧调用方照旧无条件提醒；实现不许抛错（见 running-tools.ts）。
   */
  inspectRunning?(provider: ProviderId): Promise<RunningToolsReport>
  log?(level: 'info' | 'warn', event: string, message: string, detail?: Record<string, unknown>): void
}

/**
 * 写入当前账号时服务在维护：Key 还没签下来，配置一个字都没写，所以不回滚，
 * 只让用户稍后再点一次。由 writeAccountConfig 的实现按统一分类抛出。
 */
export class AccountSourceServiceUnavailableError extends Error {
  constructor() {
    super(networkFailureMessages.serviceUnavailable)
    this.name = 'AccountSourceServiceUnavailableError'
  }
}

/** 还原失败时不能再断言原配置有效。智能体页要能独立于底层报错给出恢复入口。 */
export class AccountSourceRollbackError extends Error {}

/**
 * 这些层的失败说明「刚写进去的配置本身用不了」（unconfigured 在刚写完之后出现，
 * 同样说明写入没有落到 CLI 真正读的地方），留着只会让用户打开工具就报错，
 * 所以回滚。网络、服务维护、额度、未知不回滚：配置是对的，只是此刻确认不了或余额不够，
 * 切回官方反而让用户以为切换没生效。
 */
const rollbackLayers: ReadonlySet<ConnectionCheckLayer> = new Set<ConnectionCheckLayer>([
  'unconfigured', 'config', 'credential', 'group', 'model', 'protocol',
])

export type SwitchCheckVerdict = 'passed' | 'rollback' | 'serviceUnavailable' | 'quota' | 'unverified'

export function judgeSwitchCheck(check: Pick<ConnectionCheckResult, 'ok' | 'layer' | 'status'>): SwitchCheckVerdict {
  if (check.ok) return 'passed'
  // 维护、网关错误、防护层验证页由自检统一归到 service 层（network-failure.ts 的
  // isServiceUnavailableResponse）。写进去的配置是对的，回滚或说 Key 有问题都错。
  if (check.layer === 'service') return 'serviceUnavailable'
  // 额度层自带说法（账号余额不够，或这个工具的额度上限用完，见 connection-check.ts）。
  // 429 也落在额度层，但多半只是请求太频繁，不能说成额度用完。
  if (check.layer === 'quota' && check.status !== 429) return 'quota'
  return rollbackLayers.has(check.layer) ? 'rollback' : 'unverified'
}

/**
 * 「改用当前账号」时拿哪个当原来的型号（0.2.24 深查「反复切换」N5）。配置本来就接着当前账号这个站（来源是
 * 手填的、别的账号的）就用它现在的型号；不是（多半切回过官方）才去取切回官方前记下的那个。都没有 = undefined，
 * 照旧挑默认。这只是「原来的型号」：账号不再列它时，签发那边照旧按系列和默认挑（resolveDefaultCliModel）。
 */
export function accountSourcePreferredModel(
  current: { matchesRelay: boolean; model: string } | undefined,
  rememberedRelayModel: () => string | null | undefined,
): string | undefined {
  const model = current?.matchesRelay ? current.model.trim() : ''
  return model || rememberedRelayModel()?.trim() || undefined
}

export function shouldRollBackAfterCheck(check: Pick<ConnectionCheckResult, 'ok' | 'layer' | 'status'>): boolean {
  return judgeSwitchCheck(check) === 'rollback'
}

function toolName(provider: ProviderId): string {
  return cliCatalog[provider].name
}

function errorText(error: unknown): string {
  const reason = error instanceof Error ? error.message : error
  return typeof reason === 'string' && reason.trim() ? reason : '未提供错误详情'
}

/** 接在「……没有完成：」后面再补句号的那一段：原话自己带句号时不再叠一个（「后再试。。」）。 */
function reasonClause(error: unknown): string {
  return errorText(error).replace(/[。.]+$/, '')
}

/** 正在运行的 CLI 与 Codex 桌面端都把凭据缓存在内存里，不重开不会换账号。 */
export function restartHint(provider: ProviderId): string {
  return provider === 'codex'
    ? '已打开的 Codex（包括桌面端）需关闭后重新打开才会生效。'
    : `已打开的 ${toolName(provider)} 需关闭后重新打开才会生效。`
}

export function officialLoginHint(provider: ProviderId): string {
  switch (provider) {
    case 'claude':
      return '本机尚未登录 Claude 账号：请打开 Claude Code 后输入 /login，按提示登录。'
    case 'codex':
      return '本机尚未登录 ChatGPT 账号：请打开 Codex 后按提示使用 ChatGPT 账号登录。'
    case 'gemini':
      return '本机尚未登录 Google 账号：请打开 Gemini CLI 后按提示使用 Google 企业版账号登录。'
    case 'grok':
      return '本机尚未登录 Grok 账号：请打开 Grok CLI 后按提示在浏览器中登录。'
  }
}

export async function switchAccountSource(
  deps: AccountSourceSwitchDependencies,
  provider: ProviderId,
  target: AccountSourceTarget,
): Promise<AccountSourceSwitchResult> {
  // 只有写入前能确定未改动。写入中同样的「只读」可能来自第二个文件，仍要恢复整份备份和凭据。
  const action = target === 'account' ? '改用当前账号' : '切回官方账号'
  let blocker: ConfigWriteBlocker | null
  try {
    blocker = deps.configWriteBlocker?.(provider, target) ?? null
  } catch (error) {
    throw new Error(`${action}未完成：${reasonClause(error)}。原配置未改动。`, { cause: error })
  }
  if (blocker) {
    const advice = blocker === 'readOnly' ? '请先取消只读属性后重试。' : '请联系管理员恢复写入权限后重试。'
    throw new Error(`${action}未完成：${configWriteBlockerReasons[blocker]}。原配置未改动。${advice}`)
  }
  const wasOfficial = deps.wasOfficial(provider)
  let backupId: string
  try {
    backupId = deps.createBackup(provider).id
  } catch (error) {
    throw new Error(`切换前的备份未完成，已取消切换，配置未改动：${errorText(error)}`)
  }

  async function rollBack(): Promise<string | null> {
    const failures: string[] = []
    try { await deps.restoreBackup(backupId) } catch (error) {
      if (error instanceof AccountSourceConfigChangedError) throw error
      failures.push(errorText(error))
    }
    if (target === 'account') {
      try { await deps.restoreOfficialCredentials(provider) } catch (error) { failures.push(errorText(error)) }
    }
    try { await deps.setOfficialPreference(provider, wasOfficial) } catch (error) { failures.push(errorText(error)) }
    if (failures.length === 0) return null
    deps.log?.('warn', 'account-source.rollback-failed', `${toolName(provider)} 切换失败后没能完整恢复`, { provider, target, backupId, failures })
    return failures.join('；')
  }

  function failure(prefix: string, rollbackFailure: string | null): Error {
    if (rollbackFailure === null) return new Error(`${prefix}已恢复到切换前的配置。`)
    return new AccountSourceRollbackError(`${prefix}自动恢复也未完成（${rollbackFailure}），请在${uiPageNames().backups}中恢复切换前的备份。`)
  }

  /** 检测失败不影响切换结果：退回旧说法，照样提醒一句。 */
  async function runningHint(): Promise<{ hint: string; runningTools?: RunningToolsReport }> {
    if (!deps.inspectRunning) return { hint: restartHint(provider) }
    try {
      const runningTools = await deps.inspectRunning(provider)
      return { hint: describeRunningTools(runningTools, target), runningTools }
    } catch (error) {
      deps.log?.('warn', 'account-source.running-probe-failed', `${toolName(provider)} 切换后没能确认它还开没开着`, { provider, reason: errorText(error) })
      return { hint: restartHint(provider) }
    }
  }

  if (target === 'official') {
    try {
      await deps.writeOfficialConfig(provider)
    } catch (error) {
      if (deps.writeStarted?.() === false) throw new Error(`切回官方账号未完成：${reasonClause(error)}。原配置未改动。`)
      throw failure(`切回官方账号未完成：${reasonClause(error)}。`, await rollBack())
    }
    const present = deps.officialLoginPresent(provider)
    const loginRequired = present === false
    const { hint, runningTools } = await runningHint()
    deps.log?.('info', 'account-source.switched', `${toolName(provider)} 已切回官方账号`, { provider, target, backupId, loginRequired, running: runningTools ?? null })
    return {
      provider, target, backupId, verified: false, loginRequired,
      message: `已切回官方账号，原来的配置已备份。${loginRequired ? officialLoginHint(provider) : hint}`,
      ...(runningTools ? { runningTools } : {}),
    }
  }

  try {
    await deps.writeAccountConfig(provider)
  } catch (error) {
    // 只有完整写入并登记来源后才会报这条。读回遇到占用不代表写坏，不能拿旧配置盖过去。
    if (error instanceof GrokWriteUnconfirmedError) throw error
    if (error instanceof AccountSourceServiceUnavailableError && deps.writeStarted?.() !== true) {
      deps.log?.('warn', 'account-source.service-unavailable', `${toolName(provider)} 切到当前账号时服务暂时不可用，配置没有改动`, { provider, backupId })
      throw new Error(`改用当前账号未完成：${error.message}原配置未改动。`)
    }
    if (deps.writeStarted?.() === false) throw new Error(`改用当前账号未完成：${reasonClause(error)}。原配置未改动。`)
    throw failure(`改用当前账号未完成：${reasonClause(error)}。`, await rollBack())
  }

  let check: ConnectionCheckResult | null = null
  try {
    check = await deps.checkConnection(provider)
  } catch (error) {
    deps.log?.('warn', 'account-source.check-failed', `${toolName(provider)} 切换后的连接自检没有完成`, { provider, reason: errorText(error) })
  }
  const verdict = check ? judgeSwitchCheck(check) : null
  if (check && verdict === 'rollback') {
    const rollbackFailure = await rollBack()
    if (rollbackFailure === null) {
      deps.log?.('warn', 'account-source.rolled-back', `${toolName(provider)} 切到当前账号后自检没通过，已回滚`, { provider, layer: check.layer, backupId })
    }
    throw failure(`当前账号在 ${toolName(provider)} 上未能连通：${check.summary}。${check.nextStep ? `${check.nextStep}。` : ''}`, rollbackFailure)
  }
  const verified = verdict === 'passed'
  const { hint, runningTools } = await runningHint()
  deps.log?.('info', 'account-source.switched', `${toolName(provider)} 已切到当前账号`, { provider, target, backupId, verified, verdict, layer: check?.layer ?? null, running: runningTools ?? null })
  const status = verified ? '连接自检通过。'
    : verdict === 'serviceUnavailable' ? `但本次未能确认可用：${networkFailureMessages.serviceUnavailable}`
      : verdict === 'quota' && check ? `但${check.summary}。${check.nextStep ? `${check.nextStep}。` : ''}`
        : check ? `本次未能确认可用：${check.summary}。`
          : `连接自检未完成，请稍后${uiPageNames().checkAgain}。`
  return {
    provider, target, backupId, verified, loginRequired: false,
    message: `已改用当前账号，${status}${hint}`,
    ...(runningTools ? { runningTools } : {}),
  }
}
