import type { DiagnosticItem, DiagnosticsReport } from '../diagnostics'
import type { DiagnosticFixKind } from '../diagnostic-fixes'
import { platformCapabilitiesFor } from '../platform-capabilities'
import type { DiagnosticsCheckIssue, DiagnosticsHealthyItem, DiagnosticsOptionalItem } from '../ui-bridge/core/diagnostics-contract'

// 把一份检测结果分成界面上的三堆：需要处理、可选、正常。只重新排，不重新判断。

export type CheckFixKind = DiagnosticFixKind | 'clear-user-proxy' | 'install-node'
export type OptionalInstallId = 'python' | 'git' | 'claude' | 'codex' | 'grok' | 'codex-desktop'

interface FixCopy {
  readonly title: string
  readonly remedy: string
  readonly fixedLabel: string
  readonly undoable: boolean
}

/** 能自动修的几种。remedy 写清会动什么，删了找不回来的也写出来。 */
export const checkFixCopies: Readonly<Record<CheckFixKind, FixCopy>> = {
  'clear-user-proxy': {
    title: '另行设置的本机代理无法连接',
    remedy: '只清除当前 Windows 用户的 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY 中失效的项。确认前可查看地址，清除后不能撤销。',
    fixedLabel: '已清除当前用户失效的代理设置',
    undoable: false,
  },
  'set-aside-codex-dotenv': { title: 'Codex 文件夹中有额外设置', remedy: '停用该设置，文件会保留', fixedLabel: '已停用 Codex 的额外设置', undoable: true },
  'set-aside-home-agents-md': { title: '个人文件夹中有早期遗留的项目说明', remedy: '停用该说明，文件会保留', fixedLabel: '已停用遗留的项目说明', undoable: true },
  'clear-user-overrides': { title: '电脑中另行设置了工具地址或密钥', remedy: '删除当前用户下的这些设置，删除后不能撤销', fixedLabel: '已删除另行设置的工具地址和密钥', undoable: false },
  'install-node': { title: '未安装 Node.js', remedy: '安装 Node.js', fixedLabel: 'Node.js 已安装', undoable: false },
}

// 帮助文章按这几个编号认“这台电脑上正好有这个毛病”（xingmang/panels/pages/help/help-content.ts 的 issueId）。
const itemIds: Readonly<Record<string, string>> = {
  DISK_SPACE: 'disk',
  RUNTIME_NODE: 'node',
  PROXY_ENVIRONMENT: 'proxy',
  PROVIDER_CODEX: 'key',
}

const optionalIds: Readonly<Record<string, OptionalInstallId>> = {
  RUNTIME_PYTHON: 'python',
  RUNTIME_GIT: 'git',
  CLI_CLAUDE: 'claude',
  CLI_CODEX: 'codex',
  CLI_GROK: 'grok',
  CODEX_DESKTOP: 'codex-desktop',
}

/** 读这份连接设置的工具。Codex 命令行和桌面端读的是同一份。 */
const configReaders: Readonly<Record<string, readonly string[]>> = {
  PROVIDER_CLAUDE: ['CLI_CLAUDE'],
  PROVIDER_CODEX: ['CLI_CODEX', 'CODEX_DESKTOP'],
  PROVIDER_GROK: ['CLI_GROK'],
}

const issueKeywords: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^(?:PROXY|SYSTEM_PROXY|CLASH|CLAUDE_SETTINGS_PROXY)/, ['代理', '连不上', '断网', '网络', 'vpn', '连接', '慢']],
  [/^(?:XINGMANG_NETWORK|RELAY_DNS|CERTIFICATE_TRUST)$/, ['连不上', '断网', '网络', '连接', '慢', '超时', '证书']],
  [/^(?:PROVIDER_|CODEX_DOTENV|WORKSPACE_CONFIG)/, ['密钥', 'key', '无效', '登录', '401', 'api', '配置']],
  [/^(?:DISK_SPACE|DOCUMENTS_WRITABLE|AI_OUTPUT|FOLDER_RELOCATED)$/, ['空间', '磁盘', '保存', '写入', '文件夹']],
  [/^RUNTIME_/, ['node', '安装', '环境']],
]

export function checkItemId(code: string): string {
  return itemIds[code] ?? code.toLowerCase().replaceAll('_', '-')
}

function notInstalled(item: DiagnosticItem): boolean {
  return item.state !== 'pass' && item.details?.installed === false
}

export function resolveCheckFix(item: DiagnosticItem): CheckFixKind | null {
  if (item.state === 'pass') return null
  if (item.code === 'RUNTIME_NODE' && notInstalled(item)) return 'install-node'
  const fix = item.details?.fix
  if (item.code === 'CODEX_DOTENV' && fix === 'set-aside-codex-dotenv') return fix
  if (item.code === 'PROVIDER_ENVIRONMENT_OVERRIDE' && fix === 'clear-user-overrides') return fix
  if (item.code === 'HOME_FOLDER_LEFTOVERS' && fix === 'set-aside-home-agents-md') return fix
  if (item.code === 'PROXY_ENVIRONMENT' && fix === 'clear-user-proxy') return fix
  return null
}

/** 检测的是哪台电脑：有些工具在 Mac、Linux 上本软件装不了。 */
export interface CheckMachine {
  readonly platform: NodeJS.Platform
  readonly arch: string
}

function canInstall(id: OptionalInstallId, { platform, arch }: CheckMachine): boolean {
  const capabilities = platformCapabilitiesFor(platform, arch)
  switch (id) {
    case 'python': return capabilities.pythonRuntimeInstall === 'managed'
    // Git 在 Mac 上由系统自己的安装程序装，Linux 上要客户用系统的软件包装。
    case 'git': return capabilities.platform !== 'linux'
    case 'codex-desktop': return capabilities.codexDesktop.install === 'managed'
    case 'claude':
    case 'codex':
    case 'grok': return capabilities.cliInstall[id] === 'managed'
  }
}

function resolveMissingOptional(item: DiagnosticItem): OptionalInstallId | null {
  const id = optionalIds[item.code]
  return id && notInstalled(item) ? id : null
}

/** 没装、而且本软件替客户装得了的才给“安装”。 */
export function resolveOptionalInstall(item: DiagnosticItem, machine: CheckMachine): OptionalInstallId | null {
  const id = resolveMissingOptional(item)
  return id && canInstall(id, machine) ? id : null
}

/** 工具没装，没有连接设置是正常的，「可选」里已经写了没装。 */
function isUnusedConfig(item: DiagnosticItem, items: readonly DiagnosticItem[]): boolean {
  const readers = item.details?.exists === false ? configReaders[item.code] : undefined
  return readers !== undefined && !items.some((tool) => readers.includes(tool.code) && !notInstalled(tool))
}

function buildIssue(item: DiagnosticItem): DiagnosticsCheckIssue {
  const fix = resolveCheckFix(item)
  const copy = fix ? checkFixCopies[fix] : null
  return {
    id: checkItemId(item.code),
    title: copy?.title ?? item.title,
    remedy: copy?.remedy ?? item.summary,
    fixable: copy !== null,
    fixedLabel: copy?.fixedLabel ?? '',
    keywords: [item.title, ...issueKeywords.filter(([pattern]) => pattern.test(item.code)).flatMap(([, words]) => words)],
  }
}

export interface CheckPresentation {
  readonly issues: readonly DiagnosticsCheckIssue[]
  readonly optional: readonly DiagnosticsOptionalItem[]
  readonly healthy: readonly DiagnosticsHealthyItem[]
}

export function presentCheckItems(items: DiagnosticsReport['items'], machine: CheckMachine): CheckPresentation {
  const nodeMissing = items.some((item) => resolveCheckFix(item) === 'install-node')
  const issues: DiagnosticsCheckIssue[] = []
  const optional: DiagnosticsOptionalItem[] = []
  const healthy: DiagnosticsHealthyItem[] = []
  for (const item of items) {
    const optionalId = resolveMissingOptional(item)
    if (item.state === 'pass') healthy.push({ id: checkItemId(item.code), name: item.title, detail: item.summary })
    else if (optionalId && canInstall(optionalId, machine)) optional.push({ id: optionalId, name: item.title, status: { kind: 'missing' } })
    // 可选的、又装不了的，不给一个点了一定失败的按钮，也不算毛病，照实写没装。
    else if (optionalId) healthy.push({ id: checkItemId(item.code), name: item.title, detail: '未安装，不影响使用' })
    // npm 跟着 Node.js 一起装，不让客户看见两件事。
    else if (!isUnusedConfig(item, items) && !(item.code === 'RUNTIME_NPM' && nodeMissing)) issues.push(buildIssue(item))
  }
  // 能点一下就修好的排前面，其余照检测的次序。
  return { issues: [...issues.filter(({ fixable }) => fixable), ...issues.filter(({ fixable }) => !fixable)], optional, healthy }
}
