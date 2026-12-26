import type { ActiveProviderId } from './catalog'
import type { NativeConfigSummary } from './config-files'

/** 主进程的只读检测结果。安装、当前配置与官方凭据是三份独立证据。 */
export type WorkbenchToolInstallation = 'unsupported' | 'not-detected' | 'failed' | 'installed' | 'unknown'
export type WorkbenchToolConfiguration = 'unknown' | 'missing' | 'custom' | 'official' | 'xingmang'
export type WorkbenchOfficialCredentials = 'present' | 'absent' | 'unknown'

export interface WorkbenchToolState {
  readonly installation: WorkbenchToolInstallation
  readonly configuration: WorkbenchToolConfiguration
  /** 本机有凭据也不能据此断言订阅有效。 */
  readonly officialCredentials: WorkbenchOfficialCredentials
}

export type WorkbenchCliConfiguration = Pick<NativeConfigSummary,
  'exists' | 'hasApiKey' | 'actualBaseUrl' | 'matchesRelay' | 'configurationOwnership' | 'configurationAccountMatched'
  | 'configurationKeyReplaced' | 'configurationConflict' | 'codexAuthMode' | 'codexDeepSeek' | 'codexProviderShadowed'
  | 'configBroken' | 'codexAuthBroken' | 'officialLoginPresent' | 'grokLoginMode' | 'grokInstallerOnly'>

/** Codex 桌面端和命令行共用来源。仅凭地址、安装路径或工具版本不能判定接入。 */
export function workbenchCliConfiguration(
  provider: ActiveProviderId,
  config: WorkbenchCliConfiguration,
): WorkbenchToolConfiguration {
  if (config.configBroken || config.codexAuthBroken) return 'unknown'
  if (config.configurationConflict || config.configurationKeyReplaced || config.codexProviderShadowed || config.codexDeepSeek
    || config.configurationOwnership === 'manual') return 'custom'
  if (provider === 'codex' && config.codexAuthMode === 'chatgpt') return config.actualBaseUrl ? 'custom' : 'official'
  if (config.hasApiKey && config.matchesRelay
    && (config.configurationOwnership === 'account' || config.configurationAccountMatched === true)) return 'xingmang'
  if (!config.hasApiKey && !config.actualBaseUrl) {
    if (provider === 'claude' && config.officialLoginPresent) return 'official'
    if (provider === 'grok' && config.grokLoginMode) return 'official'
    if (provider === 'grok' && config.grokInstallerOnly) return 'missing'
  }
  return config.exists ? 'custom' : 'missing'
}
