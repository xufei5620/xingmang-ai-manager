// 自动写密钥（M1-04e）里只看数据、不动手的那一半：这一轮该给哪几家写、为什么跳过、写完算不算接好。
// 原来在旧界面 account-bootstrap.ts 里，窗口关着就没人做；动手的那一半在 account-tool-setup-service.ts。
import { activeProviderIds, cliCatalog, type ActiveProviderId, type ProviderId } from './catalog'
import type { NativeConfigSummary } from './config-files'
import { inheritedKeyExpiredMessage } from './account-key-quota'
import { classifyNetworkFailure } from './network-failure'
import { redactSecretPatterns } from './redaction-patterns'
import { relayProviderBaseUrlMatches } from './relay-sites'
import { uiPageNames } from './ui-page-names'

export type ToolKeySource = 'account' | 'manual' | 'deepseek' | 'official' | 'unknown' | 'changed' | 'missing'

/**
 * 这份配置现在用的是哪边的密钥。`unknown` 包括「客户在旧界面里标过手填、标记还没搬过来」的那些：
 * 没有证据证明是星芒写的，一律当客户自己的，绝不自动改（M1-04e 第 1 条）。
 */
export function resolveToolKeySource(config: NativeConfigSummary, provider: ProviderId): ToolKeySource {
  if (config.configReadFailed || configRepairIssue(config)) return 'unknown'
  // Codex 用 ChatGPT 登录只改 auth.json。地址还指着当前账号的服务时是一份被改到一半的配置，不是官方账号。
  if (provider === 'codex' && config.codexAuthMode === 'chatgpt') {
    return config.actualBaseUrl && relayProviderBaseUrlMatches(provider, config.actualBaseUrl, config.baseUrl) ? 'changed' : 'official'
  }
  if (provider === 'codex' && config.codexDeepSeek === true && config.hasApiKey) return 'deepseek'
  if (config.hasApiKey && config.matchesRelay) {
    if (config.configurationOwnership === 'account' || config.configurationOwnership === 'manual') return config.configurationOwnership
    return config.configurationOwnership === 'changed' ? 'changed' : 'unknown'
  }
  if (config.hasApiKey || (config.actualBaseUrl && !config.matchesRelay)) return 'unknown'
  if (config.exists && provider !== 'grok') return 'official'
  // Grok 装好就带着 config.toml，没填密钥不等于用官方账号，登录过才算。
  if (provider === 'grok' && config.exists && config.grokLoginMode) return 'official'
  return 'missing'
}

/** 读不到不代表内容损坏，不能提供重建。缺一张模型表也不需要丢掉其他设置。 */
export function configRepairIssue(config?: NativeConfigSummary): 'broken' | 'incomplete' | undefined {
  if (!config || config.configReadFailed) return undefined
  if (config.configBroken || config.codexAuthBroken) return 'broken'
  return config.grokModelIncomplete ? 'incomplete' : undefined
}

/** 配置本身接得通：密钥、地址、型号都在，工具也读得了。不联网验证。 */
export function toolConnectionConfigured(config: NativeConfigSummary, provider: ProviderId): boolean {
  if (config.configReadFailed || configRepairIssue(config) || (provider === 'codex' && config.codexProviderShadowed)) return false
  const source = resolveToolKeySource(config, provider)
  if (source === 'official') return true
  if (source === 'deepseek') return Boolean(config.model.trim())
  return config.hasApiKey && config.matchesRelay && Boolean(config.model.trim())
    && !(provider === 'codex' && config.codexAuthMode === 'chatgpt')
}

export type ToolSetupSkip = 'not-installed' | 'detection-failed' | 'official' | 'customer-key' | 'unconfirmed' | 'configured'

export interface ToolInstallState {
  installed: boolean
  detectionFailed: boolean
}

/** login：重新核对已经接好的那几家；restore：接好的不动，只补缺的，和配置里还留着被换掉那把的。 */
export type ToolSetupMode = 'login' | 'restore'

export interface ToolSetupPlanInput {
  configs: Readonly<Record<ActiveProviderId, NativeConfigSummary>>
  installs: Readonly<Record<ActiveProviderId, ToolInstallState>>
  officialProviders: readonly ProviderId[]
  mode: ToolSetupMode
  /** 缺省 = 全部还在管的工具。 */
  only?: readonly ActiveProviderId[]
}

export interface ToolSetupPlan {
  targets: ActiveProviderId[]
  skipped: Partial<Record<ActiveProviderId, ToolSetupSkip>>
  preferredModels: Partial<Record<ActiveProviderId, string>>
}

function planTool(input: ToolSetupPlanInput, provider: ActiveProviderId): ToolSetupSkip | null {
  const install = input.installs[provider]
  if (install.detectionFailed) return 'detection-failed'
  if (!install.installed) return 'not-installed'
  const config = input.configs[provider]
  if (config.configReadFailed || configRepairIssue(config)) return 'unconfirmed'
  if (input.officialProviders.includes(provider)) return 'official'
  const source = resolveToolKeySource(config, provider)
  switch (source) {
    case 'official': return 'official'
    case 'manual':
    case 'deepseek': return 'customer-key'
    case 'changed': return 'unconfirmed'
    case 'unknown':
      // 唯一的例外同 permitsShadowedCodexRepair：密钥正是当前账号签给 Codex 的那把，只是写在它不认的名字下。
      return provider === 'codex' && config.codexProviderShadowed === true && config.matchesRelay
        && config.configurationOwnership === 'unknown' && config.configurationAccountMatched === true ? null : 'unconfirmed'
    // 工具读不了的配置合并写不进去；来源也说不准，留给客户点「修复」。
    case 'missing': return config.configBroken || config.codexAuthBroken ? 'unconfirmed' : null
    case 'account':
      // 换了分组、停用了密钥，只认配置里真是被换掉的那把：客户在密钥页自己挑的，来源也是当前账号，不能跟着换。
      return input.mode === 'restore' && toolConnectionConfigured(config, provider)
        && config.configurationKeyReplaced !== true ? 'configured' : null
  }
}

export function buildToolSetupPlan(input: ToolSetupPlanInput): ToolSetupPlan {
  const plan: ToolSetupPlan = { targets: [], skipped: {}, preferredModels: {} }
  for (const provider of activeProviderIds) {
    if (input.only && !input.only.includes(provider)) continue
    const skip = planTool(input, provider)
    if (skip) {
      plan.skipped[provider] = skip
      continue
    }
    plan.targets.push(provider)
    const model = input.configs[provider].model.trim()
    if (model) plan.preferredModels[provider] = model
  }
  return plan
}

export interface ToolSetupAttention {
  /** 客户自行配置的仍能打开；只有文件确实无法使用才阻止启动。 */
  blockLaunch?: true
  /** 给客户看的一句话。 */
  reason: string
  /** retry：再试一次可能就好；confirm-key：要客户确认换新密钥；switch-source：要客户选账号来源；none：重试没用。 */
  action: 'retry' | 'confirm-key' | 'switch-source' | 'none'
}

const genericFailure = '密钥没有写入，请重试。'
const expiredText = inheritedKeyExpiredMessage.replace(/[。.\s]+$/, '')
const productNames = [...Object.values(cliCatalog).map((entry) => entry.name), 'Claude Code', 'Codex CLI', 'Codex', 'Grok CLI', 'Grok', 'Node.js', 'Git', 'CLI']
// 1.0 的页名和按钮名里本来就有的英文。认不出来，「密钥已停用，请到……启用」会被换成“请重试”，客户照着重试永远不会好。
const pageNamesWithLetters = ['「设置 › API Key」', '「API 密钥」', '「AI 智能体」']

function readableReason(message: string): boolean {
  // 配置写错的那一行只报行号，三位数的行号不是错误码。
  let rest = message.replace(/（第 \d+ 行附近）/g, '')
  for (const name of [...pageNamesWithLetters, ...productNames]) rest = rest.split(name).join('')
  // 路径、网址、错误码、英文原话都不上屏；完整原因在运行日志里。
  return /[\u4e00-\u9fff]/.test(rest) && !/[A-Za-z]{2,}|[\\/]|\d{3,}/.test(rest) && message.length <= 120
}

export function describeToolSetupFailure(message: string, provider: ActiveProviderId): ToolSetupAttention {
  if (message.includes(expiredText)) return { reason: `原密钥已到期，${uiPageNames().keys.replaceExpired[provider]}。`, action: 'confirm-key' }
  if (/分组不存在、不可用或名称重复|不可使用分组/.test(message)) return { reason: '当前账号尚未开通此工具，请联系客服。', action: 'none' }
  const network = classifyNetworkFailure(message)
  if (network === 'tls') return { reason: '网络连接被拦截，密钥没有写入。请更换网络后重试。', action: 'retry' }
  if (network === 'certDate') return { reason: '本机系统时间不准确，密钥没有写入。请校准时间后重试。', action: 'retry' }
  if (network === 'serviceUnavailable') return { reason: '服务暂时不可用，稍后将自动重试。', action: 'retry' }
  if (network) return { reason: '当前网络不可用，联网后将自动写入密钥。', action: 'retry' }
  const safe = redactSecretPatterns(message.trim())
  return { reason: readableReason(safe) ? safe : genericFailure, action: 'retry' }
}

export const configReadFailure = { reason: '未能读取工具配置，请检查文件权限后重新检测。', action: 'retry', blockLaunch: true } as const

export function configRepairAttention(config: NativeConfigSummary | undefined): ToolSetupAttention | null {
  const issue = configRepairIssue(config)
  if (!issue) return null
  const problem = issue === 'broken' ? '配置文件已损坏' : '配置中缺少默认模型的设置'
  return { reason: `${problem}，请在「管理」中重新选择「账号来源」，先备份再修复。`, action: 'switch-source', blockLaunch: true }
}

/** 一轮做完以后，没接好的要给客户一句原因；接好的返回 null。 */
export function describeToolSetupSkip(skip: ToolSetupSkip, config: NativeConfigSummary, provider: ActiveProviderId): ToolSetupAttention | null {
  if (config.configReadFailed) return configReadFailure
  const repair = configRepairAttention(config)
  if (repair) return repair
  switch (skip) {
    case 'detection-failed': return { reason: '未能检测安装状态，请重新检测。', action: 'retry' }
    case 'not-installed': return { reason: '工具尚未安装。', action: 'none' }
    case 'configured':
    case 'official':
    case 'customer-key':
      return toolConnectionConfigured(config, provider) || skip === 'official' ? null
        : { reason: '连接设置不完整，请重新选择账号来源。', action: 'switch-source' }
    case 'unconfirmed':
      // 客户原来就能用的照旧能用，只是星芒不改它。
      return toolConnectionConfigured(config, provider) ? null
        : { reason: '现有配置不是由星芒写入，已保留。如需使用星芒账号，请重新选择账号来源。', action: 'switch-source' }
  }
}

export function verifyToolSetup(config: NativeConfigSummary, provider: ActiveProviderId): ToolSetupAttention | null {
  if (config.configReadFailed) return configReadFailure
  return config.configurationOwnership === 'account' && toolConnectionConfigured(config, provider) ? null
    : { reason: '密钥写入后核对未通过，请重试。', action: 'retry' }
}

/** 全是网络问题才等联网后自动补；掺着别的原因时补跑也好不了。 */
export function blockedByNetwork(messages: readonly string[]): boolean {
  return messages.length > 0 && messages.every((message) => classifyNetworkFailure(message) !== null)
}
