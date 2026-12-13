import { buildClaudeDesktopOtherVolumeMessage } from '../../../../electron/claude-desktop-install-failure'
import type { ProviderConfigSummary } from '../../../../electron/ipc-contract'
import type { AntigravityPresentation } from './antigravity'
import type { presentExternalClients } from './external-model'
import { isAccountNotEnabledFailure } from './key-sync-failure'
import { launchEvidenceFor } from './launch-evidence'
import { brokenConfigDetails, brokenConfigOf, ccSwitchLeftoverFor, codexNeedsRepair, isUnrecognizedInstall, type ToolPresentation } from './model'
import { isNetworkFailureText } from './online-resync'
import { toolRouteLabel } from './route-label'
import { sharedSourceNotes } from './SourceMenu'

type External = ReturnType<typeof presentExternalClients>[number]
export type ConnectionTool = ToolPresentation | External | AntigravityPresentation

export interface ConnectionContext {
  account: '星芒账号' | '历史账号' | null
  config?: ProviderConfigSummary
  checkedAt?: string
  offline?: boolean
  pending?: boolean
  failed?: boolean
  syncError?: string
  installFailed?: boolean
  subscriptionPending?: boolean
}

interface Evidence {
  source: string
  settings: string
  action: 'home' | 'review' | 'setup' | 'inspect' | 'support' | 'wait'
  note?: string
  account?: boolean
  model?: string
  route?: string
  listed?: boolean
  opened?: boolean
  running?: boolean
}

// 详情不回显原始报错、路径、地址、配置摘要或任意自定义名称。
function version(value: string | null) {
  return value && /^v?\d{1,6}(?:\.\d{1,8}){1,3}(?:-(?:beta|rc|alpha)\.?\d{0,4})?$/i.test(value)
    ? 'v' + value.replace(/^v/i, '') : '版本未识别'
}

function modelName(value: string | null) {
  return value && /^(?:claude|gpt|grok|deepseek|o[134])(?:[.-](?:[0-9]{1,8}[a-z]?|opus|haiku|sonnet|codex|mini|pro|nano|fast|latest|flash|code|chat|thinking|reasoning|high|medium|low|max|v\d)){1,7}$/i.test(value)
    ? value : undefined
}

function unknown(note: string, action: Evidence['action'] = 'inspect', source = '尚未确认'): Evidence {
  return { settings: '未核对', source, note, action }
}

function accountSource(context: ConnectionContext) {
  return context.account ? '当前账号 · ' + context.account : '账号归属未确认'
}

function official(name: string): Evidence {
  return { source: '官方账号 · ' + name, settings: '已选择官方登录', action: 'home',
    note: '请在工具中确认登录和套餐。用量与费用以官方账号为准。' }
}

function cliSettings(tool: ToolPresentation, context: ConnectionContext): Evidence {
  const { config, syncError } = context
  const { id, provider, source } = tool
  if (!config) return unknown('没有读到设置，请重新检测。')
  const proof = launchEvidenceFor(config, id)
  if (proof?.changed) return unknown('打开前读到的设置有变化，请重新检测后确认来源。')
  if (proof?.overridden) {
    return { ...unknown('上次打开的项目有自己的设置，账号和用量归属请在项目中核对。可从首页选择其他文件夹。', 'home', '项目自设'), opened: true }
  }
  const broken = brokenConfigOf(config, provider)
  if (broken) return unknown(brokenConfigDetails[broken], 'review')
  if (config.configBroken || config.configurationConflict || config.codexCustomProvider || config.claudeCustomCredential
    || config.relayRouteState === 'managed-elsewhere' || ccSwitchLeftoverFor(config, provider, source) || codexNeedsRepair(config, provider)) {
    return unknown('已有自定义设置或其他工具管理的配置。请先查看冲突，确认要保留的来源。', 'review', '其他设置或存在冲突')
  }
  if (source === 'changed' || config.configurationKeyReplaced) {
    return unknown('原来的设置或密钥有变动，无法确认当前用的是哪个账号。请核对来源，必要时查看备份。', 'review')
  }
  if (source === 'official' && (config.officialLoginPresent || config.codexAuthMode === 'chatgpt' || config.grokLoginMode)) {
    return official(provider === 'codex' ? 'ChatGPT' : provider === 'grok' ? 'Grok' : 'Claude')
  }
  if (source === 'unknown' && (config.hasApiKey || config.actualBaseUrl)) {
    return unknown('已有其他来源的设置，不能确认额度归属。请先核对，保留原设置也可以。', 'review', '其他或未知')
  }
  if (syncError && source !== 'manual' && source !== 'deepseek') {
    if (isAccountNotEnabledFailure(syncError)) return unknown('当前账号尚未开通此工具，请联系客服确认。', 'support')
    return isNetworkFailureText(syncError) || /ETIMEDOUT|超时/i.test(syncError)
      ? unknown('网络连接失败或超时，尚未确认账号设置。联网后请重新检测。')
      : unknown('未能取得或写入当前账号的密钥，请检查账号权限和配置。', 'setup')
  }
  if (!config.hasApiKey || !tool.configured) {
    return unknown(!config.hasApiKey ? '未确认官方登录，也未找到可用的密钥。请选择登录来源。' : '连接设置不完整，请核对账号和模型。', 'setup', '未确认登录')
  }
  if (source === 'account' && !context.account) return unknown('请先登录星芒，再核对这份设置的归属。', 'setup')
  if (source !== 'account' && source !== 'manual' && source !== 'deepseek') return unknown('请核对当前设置的来源。', 'review')
  const manual = source !== 'account'
  const override = config.workspaceModelOverride === true && id === 'codex'
  const restart = config.relayRouteState === 'restart'
  const evidence = !override && !restart ? proof : undefined
  return {
    action: evidence?.listed === false ? 'review' : 'home', source: manual ? source === 'deepseek' ? '手动 · DeepSeek' : '手动填写的密钥' : accountSource(context),
    settings: '已核对本机设置', account: !manual,
    model: override ? undefined : modelName(config.model),
    route: config.relayLine === 'other' || source === 'deepseek' ? undefined : toolRouteLabel(config, source)?.text,
    listed: evidence?.listed, opened: evidence?.opened,
    note: restart ? '线路已变更，请完全退出并重开工具，让新设置生效。'
      : override ? '项目自设了模型，请在该项目中确认实际选择。'
      : manual ? '用量归属取决于这把密钥，请向提供方确认。'
      : evidence?.listed === false ? '本次清单没有列出设置的模型，请在配置中核对可选模型。' : undefined,
  }
}

function clientSettings(tool: External, context: ConnectionContext): Evidence {
  const { status } = tool
  if (status.configurationError) return unknown('未能读取客户端设置。请检查配置，保留现有内容后再尝试。', 'review')
  if (status.keyPending || status.routePending) return unknown('客户端还没有采用新的账号或线路。请完全退出客户端，重新检测后再打开。')
  if (status.officialAccount) return official('Claude')
  if (status.configured && tool.ready && status.configurationSource === 'xingmang' && context.account) {
    return { settings: '已核对本机设置', source: accountSource(context), account: true, action: 'home',
      model: modelName(status.model), running: status.running }
  }
  if (status.configurationSource !== 'missing' || status.configurationReady) {
    return unknown('本机有其他设置或无法确认账号归属。请核对客户端选择，保留已有设置。', 'review', '其他或未知')
  }
  return unknown('尚未确认客户端的连接设置。请先选择来源。', 'setup')
}

function gatewaySettings(tool: AntigravityPresentation, context: ConnectionContext): Evidence {
  if (tool.incomplete) return unknown('未能确认两端的设置，请重新检测。')
  if (tool.external) return unknown('已保留外部配置。如需改用当前账号，可选择接管，两端都会变更。', 'home', '外部配置')
  if (tool.official) return official('Google')
  if (tool.configured && context.account) return { settings: '已核对本机设置', source: accountSource(context), account: true, action: 'home' }
  return unknown('尚未确认账号设置。打开时会按需准备当前账号的连接。', 'home')
}

export function describeConnection(tool: ConnectionTool, context: ConnectionContext) {
  const cli = 'provider' in tool
  const gateway = 'target' in tool
  const installed = gateway ? tool.installed : tool.status.installed
  const restricted = !cli && !gateway && tool.id === 'claudeDesktop'
    ? /^Claude Desktop 安装在 ([A-Z]) 盘，星芒无法识别，需移回 ([A-Z]) 盘才能使用/.exec(tool.status.detectionError ?? '') : null
  const failed = context.failed || (cli ? Boolean(tool.error) : gateway ? tool.incomplete && !installed : Boolean(tool.status.detectionError))
  const source = cli && tool.id !== 'codexDesktop' ? tool.status.installSource : null
  const origin = source === 'native' ? '原生安装' : source === 'npm' ? 'npm 全局安装' : source === 'path' ? '其他来源' : '来源未确认'
  const program = restricted ? '安装位置识别受限' : failed ? '检测未完成'
    : !installed ? '本次未检测到' : ['已找到', origin, gateway ? '版本未识别' : version(cli ? tool.currentVersion : tool.status.version)].filter(Boolean).join(' · ')
  const shared = sharedSourceNotes[cli ? tool.provider : gateway ? 'antigravity' : 'claude']
  const facts = restricted ? unknown(buildClaudeDesktopOtherVolumeMessage(restricted[1], restricted[2]))
    : context.pending ? unknown('正在更新这份检测结果，请稍候。', 'wait')
    : failed ? unknown('无法确认程序或配置状态。请重新检测，仍然失败可在检查页查看原因。')
    : !installed ? unknown(tool.id === 'workbuddy' ? '请自行安装 WorkBuddy，完成后再重新检测。'
      : context.installFailed ? '上次安装未完成，请先重新检测，再按实际状态处理。' : '安装后再确认账号来源。', tool.id === 'workbuddy' || context.installFailed ? 'inspect' : 'home')
    : cli && isUnrecognizedInstall(tool.status) ? unknown('无法核实这份安装的来源，星芒不会运行它。', 'home')
    : context.offline ? unknown('当前离线，无法确认账号和模型。联网后请重新检测。')
    : cli ? cliSettings(tool, context) : gateway ? gatewaySettings(tool, context) : clientSettings(tool, context)
  // 仅用本轮已有的归属证据。历史配置里点选的任意账号密钥、未完成的同步都不推断账单归属。
  const usageVerified = Boolean(facts.account && facts.action === 'home' && !context.subscriptionPending
    && (!cli || (context.config?.configurationAccountMatched === true && context.config.matchesRelay
      && context.config.relayRouteState !== 'restart' && context.config.relayLine !== 'other'
      && !context.config.workspaceModelOverride)))
  return { ...facts, program, shared, usageVerified }
}
