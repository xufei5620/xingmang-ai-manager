import { setupTools, type SetupState, type SetupSummary, type SetupTool } from '../../setup'
import type { CliController, CliId, CliRow } from '../cli/controller'
import type { DesktopController } from '../desktop/controller'
import type { DesktopId } from '../desktop/model'

export const cliIds: readonly CliId[] = ['claude', 'codex', 'antigravity', 'grok']
export const companionFor: Partial<Record<CliId, SetupTool>> = {
  codex: 'codexDesktop', claude: 'claudeDesktop', antigravity: 'antigravityDesktop',
}

export function setupAction(row: SetupRow): 'install' | 'connect' | undefined {
  if (row.pending || row.progress || row.error || row.unsupported) return
  if (row.canInstall && row.installed === false) return 'install'
  if (row.installed && row.canConnect && !row.configured && !row.preserveConfig) return 'connect'
}

export const toolNames: Record<SetupTool, string> = {
  claude: 'Claude Code', codex: 'Codex CLI', antigravity: 'Antigravity CLI', grok: 'Grok Build CLI',
  claudeDesktop: 'Claude 桌面端', codexDesktop: 'Codex 桌面端', antigravityDesktop: 'Antigravity 桌面端',
}
export const stateLabels: Record<SetupState, string> = {
  checking: '正在检测', missing: '未安装', installed: '已安装', connect: '已安装，待连接',
  ready: '已连接星芒', preserved: '保留已有配置', blocked: '需要检查', busy: '处理中',
  error: '未完成', unsupported: '暂不支持',
}
export function desktopId(tool: SetupTool): DesktopId | undefined {
  switch (tool) {
    case 'codexDesktop': case 'claudeDesktop': return tool
    case 'antigravityDesktop': return 'antigravity'
    default: return undefined
  }
}

type Tools = ReturnType<CliController['snapshot']>
type Desktops = ReturnType<DesktopController['snapshot']>
export interface SetupRow extends CliRow {
  unsupported?: boolean
  warning?: string
}

export function setupRow(id: SetupTool, cli: Tools, desktops: Desktops, ids: readonly DesktopId[]): SetupRow {
  const desktop = desktopId(id)
  if (!desktop) return cli[id as CliId] ?? { pending: true }
  const row = desktops[desktop]
  if (!ids.includes(desktop) || row?.hidden) return { unsupported: true }
  if (!row) return { pending: true }
  const { device, progress, pending, notice, cancelling, error } = row
  const shared = desktop === 'codexDesktop' ? cli.codex : undefined
  const configUnknown = shared?.configUnknown
  const codex = shared?.codexDesktopStatus ?? (shared?.preserveConfig ? 'preserved'
    : shared?.configured ? 'blocked' : undefined)
  return {
    ...device, pending, notice, cancelling, error,
    configUnknown,
    canConnect: device?.canConnect && !configUnknown && (!codex || codex === 'connect'),
    configured: device?.configured || (device?.installed && codex === 'ready'),
    preserveConfig: device?.preserveConfig || configUnknown || (device?.installed && codex === 'preserved'),
    detail: device?.detail ?? (!configUnknown && device?.installed && codex === 'blocked' ? '暂时无法确认 Codex 配置，请重新检测。'
      : device?.running && !device.configured && codex !== 'ready' ? '请先退出应用，再重新检测。' : undefined),
    progress: progress && { label: progress.label, percent: progress.percent, cancellable: !!progress.cancel },
  }
}

export function setupState(row: SetupRow): SetupState {
  if (row.unsupported) return 'unsupported'
  if (row.progress) return 'busy'
  if (row.pending) return 'checking'
  if (row.error || row.notice?.error) return 'error'
  if (row.installed) {
    if (row.configUnknown) return 'installed'
    if (row.preserveConfig) return 'preserved'
    if (row.configured) return 'ready'
    if (row.canConnect) return 'connect'
    return 'installed'
  }
  if (row.installed === undefined && !row.canInstall) return 'unsupported'
  return row.canInstall ? 'missing' : 'blocked'
}

export interface SetupMember {
  id: SetupTool
  row: SetupRow
}

// Each planned installation or connection contributes one share of the bar.
// An unmeasured first step stays indeterminate. Only a completed probe can finish the job.
export function bundlePercent(plan: { index: number; total: number } | undefined, percent?: number) {
  if (!plan) return percent
  if (plan.total < 1 || (!plan.index && percent === undefined)) return
  return Math.min(99, Math.round((plan.index * 100 + (percent ?? 0)) / plan.total))
}

export function setupMembers(primary: CliId, cli: Tools, apps: Desktops, ids: readonly DesktopId[]): SetupMember[] {
  const members: SetupMember[] = [{ id: primary, row: setupRow(primary, cli, apps, ids) }]
  const companion = companionFor[primary]
  if (companion) {
    const row = setupRow(companion, cli, apps, ids)
    if (!row.unsupported) members.push({ id: companion, row })
  }
  return members
}

// One command applies only to this brand. Wait for the whole inventory, and
// never call a pair connected when only one of its members is ready.
export function bundleSummary(members: readonly SetupMember[]) {
  const states = members.map(({ row }) => setupState(row))
  const pending = states.includes('checking')
  const failed = members.some(({ row }) => row.error)
  const actions = pending || failed ? [] : members.filter(({ row }) => setupAction(row))
  const installs = actions.filter(({ row }) => setupAction(row) === 'install')
  const sharedPreserved = members[0]?.id === 'codex' && members[0].row.preserveConfig
  const state = states.includes('busy') ? 'busy'
    : pending ? 'checking'
    : states.includes('error') ? 'error'
    : states.includes('blocked') ? 'blocked'
    : states.includes('unsupported') ? 'unsupported'
    : states.includes('missing') ? states.every((s) => s === 'missing') ? 'missing' : 'partial'
    : states.includes('connect') ? 'connect'
    : states.includes('preserved') ? 'preserved'
    : states.every((s) => s === 'ready') ? 'ready' : 'installed'
  // A returning user may have installed either half of a pair with an older
  // client. Name the missing part before any download starts.
  const existing = state === 'partial' && installs.length === 1
    ? members.find(({ row }) => row.installed === true) : undefined
  const missing = existing ? desktopId(installs[0].id) ? '桌面端' : '命令行' : undefined
  const label = existing ? (desktopId(existing.id) ? '桌面端已安装' : '命令行已安装')
    : state === 'partial' ? '部分已安装' : stateLabels[state]
  const button = missing ? '补装' + missing
    : !actions.length ? '重新检测'
    : !installs.length ? '连接星芒'
    : sharedPreserved || actions.every(({ row }) => row.preserveConfig) ? '仅安装' : '安装并配置'
  const preserve = members.some(({ row }) => row.preserveConfig && !row.configUnknown)
  const hint = preserve && installs.length ? '保留已有账号及配置'
    : existing && !sharedPreserved && !installs[0].row.preserveConfig ? '补装后检查配置'
    : undefined
  return { state, label, button, hint, pending, choices: actions.map(({ id }) => id) }
}

// Never forward labels, errors, paths, names or account identifiers to the workbench.
export function summarize(cli: Tools, desktops: Desktops, ids: readonly DesktopId[]): SetupSummary {
  const summary: SetupSummary = {}
  for (const tool of setupTools) summary[tool] = setupState(setupRow(tool, cli, desktops, ids))
  return summary
}

export function preparation(id: SetupTool, row: SetupRow, windows: boolean) {
  if (row.progress) return '安装任务会在后台继续。'
  if (row.pending || row.error) return ''
  if (row.unsupported) return '此系统暂不支持管理该应用。'
  if (row.canInstall) {
    const steps = []
    if (row.needsNode) steps.push('先安装 Node.js 和 npm。')
    else if (!desktopId(id) && id !== 'antigravity') steps.push('需要时会补装或更新 Node.js。')
    steps.push('优先从国内下载并安装' + (desktopId(id) ? '此桌面应用。' : '此命令行工具。'))
    if (windows && id === 'claude') steps.push('缺少 Git 时会一并安装。')
    if (!row.preserveConfig) steps.push('安装后检查配置，空白配置将接入当前星芒账号。')
    return steps.join('')
  }
  if (row.canConnect) return '将为此工具配置当前星芒账号和中转线路，保留已有的其他账号或自定义设置。'
  if (row.configured) return '已经可以使用当前账号，无需重复配置。'
  if (row.preserveConfig && !row.configUnknown && !row.detail) return '已保留原有账号或自定义设置。'
  return ''
}
