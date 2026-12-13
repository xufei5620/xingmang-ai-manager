import type { ProviderConfigSummary, ToolModelCheck } from '../../../../electron/ipc-contract'
import { diagnosticsRevision } from '../app/environment-status'
import type { ToolId } from './model'

// 只记本次盘点内的结果。重新读取设置（含切账号、切站）会换对象；不保存路径、密钥预览或账号标识。
// Codex 两张卡共用设置，但其中一个打开过，不能算另一个也打开过。
interface LaunchEvidence {
  revision: number
  listed?: boolean
  opened?: boolean
  overridden?: boolean
  changed?: boolean
}
const observations = new WeakMap<ProviderConfigSummary, Partial<Record<ToolId, LaunchEvidence>>>()

export function launchEvidenceFor(config: ProviderConfigSummary, tool: ToolId) {
  const entry = observations.get(config)?.[tool]
  return entry?.revision === diagnosticsRevision() ? entry : undefined
}

export function beginLaunchEvidence(config: ProviderConfigSummary, tool: ToolId) {
  const tools = observations.get(config) ?? {}
  const entry: LaunchEvidence = { revision: diagnosticsRevision() }
  tools[tool] = entry
  observations.set(config, tools)
  return (read: ProviderConfigSummary, check: ToolModelCheck['status'], opened: boolean, overridden = false) => {
    if (tools[tool] !== entry || entry.revision !== diagnosticsRevision()) return
    // 打开前重读过配置。与首页看到的不同，就不能拿新结果替旧配置背书。
    if (config.updatedAt !== read.updatedAt || config.model !== read.model || config.relayLine !== read.relayLine
      || config.configurationOwnership !== read.configurationOwnership || config.configurationAccountMatched !== read.configurationAccountMatched
      || config.hasApiKey !== read.hasApiKey || config.matchesRelay !== read.matchesRelay || read.configurationKeyReplaced
      || config.codexAuthMode !== read.codexAuthMode || config.relayRouteState !== read.relayRouteState
      || config.workspaceModelOverride !== read.workspaceModelOverride || config.officialLoginPresent !== read.officialLoginPresent
      || read.configurationConflict || read.codexCustomProvider || read.claudeCustomCredential) {
      entry.changed = true
      return
    }
    entry.overridden = overridden
    entry.listed = overridden || check === 'skipped' ? undefined : check === 'ok' || check === 'upgrade'
    entry.opened = opened
  }
}
