// 一键检测里「运行环境与工具」那几项（#1070 第 9 步，从 diagnostics.ts 的 runDiagnostics 原样搬来）：Node.js、它自带的
// 安装组件、Python、Git 装没装、是哪一版，各家命令行工具和 Codex 桌面端装没装，各家工具的连接设置是不是连到当前账号
// （导出的报告里另写工具配置走的是哪条线路）；以及一个命令行工具都没装时 Node.js 那两项降成「需留意」。
//
// 各类检查共用的那份在 diagnostics-context.ts；这里只 import diagnostics.ts 的类型，免得两个文件互相 require。
import { activeProviderIds, cliCatalog, type ProviderId } from './catalog'
import type { ProviderConfigRoots } from './codex-home'
import { runCommand, trustedCommandEnvironment } from './command-runner'
import {
  inspectCodexDaemonAutoStart,
  inspectCodexRelayWebsockets,
  inspectXingmangImageMcpRegistration,
  type CodexDaemonAutoStart,
  type CodexRelayWebsocketsInspection,
  type NativeConfigInspection,
  type XingmangImageMcpRegistration,
  type XingmangImageMcpRegistrationState,
} from './config-files'
import { configWriteBlockerReasons } from './config-write-blocker'
import type { CheckDefinition, CheckOutcome, DiagnosticItem, DiagnosticToolStatus } from './diagnostics'
import { relayLineNames, scannedCodexDesktopStatus, type DiagnosticsContext } from './diagnostics-context'
import { pathForDisplay, pathOrIdentifierForDisplay, safeUrlForDisplay } from './diagnostics-redaction'
import { gitMissingImpact, gitMissingNotice } from './git-runtime'
import { commandLineToolsShimNotice, xcodeLicensePendingNotice } from './macos-command-line-tools'
import { platformCapabilitiesFor } from './platform-capabilities'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { relayProviderBaseUrlEquals, relaySiteEndpointChoices, resolveRelaySite, type RelayEndpointId } from './relay-sites'
import { resolveWindowsPowerShellExecutable } from './windows-elevation'

const runtimeCheckTitles: Readonly<Record<'node' | 'npm' | 'python', string>> = {
  node: 'Node.js',
  // npm 是 Node.js 自带的，客户不需要认识这个名字。
  npm: 'Node.js 自带的安装组件',
  python: 'Python',
}

/**
 * 检查页「Codex 桌面端」那一项单独跑时的脚本。跑在 trustedCommandEnvironment() 下，
 * 有一条命令要 PowerShell 自己去找模块就得把系统模块整个扫一遍（CI 上 20 多秒），
 * 远超这一项的 6 秒，检查页就报「读不到」；所以开头先按名字导入用到的模块。
 */
export const diagnosticsCodexDesktopProbeModules = [
  'Microsoft.PowerShell.Utility',
  'Appx',
  'Microsoft.PowerShell.Management',
  'StartLayout',
] as const

export const diagnosticsCodexDesktopProbeTimeoutMs = 6_000

export function buildDiagnosticsCodexDesktopProbeScript(): string {
  return [
    buildPowerShellModuleImportStatement(diagnosticsCodexDesktopProbeModules),
    '$app=@(Get-StartApps | Where-Object { $_.AppID -like "OpenAI.Codex*!App" } | Select-Object -First 1 Name,AppID)',
    // AppX registration is per user. Do not fall back to Get-AppxPackage
    // -AllUsers: a normal account is commonly denied that query, and an
    // elevated manager could otherwise report another user's package as
    // launchable from the current profile.
    'if ($app.Count -eq 0) { $pkg=@(Get-AppxPackage -Name "OpenAI.Codex*" | Sort-Object Name | Select-Object -First 1 PackageFamilyName,Version); if ($pkg.Count -gt 0) { $app=@([pscustomobject]@{Name="Codex Desktop $($pkg[0].Version)";AppID="$($pkg[0].PackageFamilyName)!App"}) } }',
    '$running=@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "Codex*" }).Count -gt 0',
    '[pscustomobject]@{Name=$app.Name;AppID=$app.AppID;Running=$running}|ConvertTo-Json -Compress',
  ].join(';')
}

async function defaultInspectCodexDesktop(signal: AbortSignal): Promise<DiagnosticToolStatus> {
  if (process.platform !== 'win32') return { installed: false, version: null, path: null, running: false }
  const script = buildDiagnosticsCodexDesktopProbeScript()
  const result = await runCommand({
    executable: resolveWindowsPowerShellExecutable(),
    argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
  }, {
    env: trustedCommandEnvironment(),
    trustedOnly: true,
    timeoutMs: diagnosticsCodexDesktopProbeTimeoutMs,
    maxOutputBytes: 64 * 1024,
    signal,
  })
  const parsed = JSON.parse(result.stdout) as { Name?: unknown; AppID?: unknown; Running?: unknown }
  const appId = typeof parsed.AppID === 'string' ? parsed.AppID : null
  return {
    installed: Boolean(appId),
    version: typeof parsed.Name === 'string' ? parsed.Name : null,
    path: appId,
    running: parsed.Running === true,
  }
}

/** 工具配置这会儿该用的那条线路，和那条线路上这个工具的地址。 */
interface ProviderRelayLine {
  siteId: string
  line: RelayEndpointId
  baseUrl: string
}

// 只认每条线路自己的地址：写着旧地址（别名）的配置说不上走的是哪条，下次保存会改成线路自己的地址。
function providerRouteLine(siteId: string, provider: ProviderId, actual: string): RelayEndpointId | null {
  const endpoint = relaySiteEndpointChoices(siteId)
    .find((choice) => relayProviderBaseUrlEquals(actual, resolveRelaySite(siteId, choice.id).providerBaseUrls[provider]))
  return endpoint?.id ?? null
}

// 「Codex 连接设置」导出报告里的一行：换线路后旧对话还走原来的地址时，客服先看它（xm 三线路 C16）。
// 客户自己设成开的也是一种选择，检查页详情不列这个键，不提醒。
const codexDaemonAutoStartNames: Readonly<Record<CodexDaemonAutoStart, string>> = {
  on: '开',
  off: '关',
  default: '未设置（0.157 起默认开启）',
}

// 同一份报告里的「Codex 长连接」：长连接时 Codex 每轮只传新增的那段，普通请求每轮都把整段对话重新上传。
// 客户的 Codex 慢、上传多时，客服先看这一行是开关卡在关、没写，还是开着（那就看线路：线路1 由服务端回 426 退回普通请求）。
// 跟后台服务那行一样只进报告、不改检查结果：别家型号写关是星芒按型号写的，本来就对。
function codexRelayWebsocketsName({ setting, gptModel }: CodexRelayWebsocketsInspection): string {
  if (setting === 'on') return gptModel ? '开' : '开（当前不是 GPT 型号，长连接可能连不上）'
  if (setting === 'off') return gptModel ? '关（当前是 GPT 型号：每轮都会重新上传整段对话）' : '关（当前不是 GPT 型号，本来就不走长连接）'
  return gptModel ? '未设置（命令行当关处理：每轮都会重新上传整段对话）' : '未设置'
}

// 「连接设置」那几行导出报告里的「画图工具」（「星芒画图 skill 优化需求」A4）：客户说 AI 不会画图时，客服先看这家工具里
// 登记上没有、没登记是为什么。没登记上的原因首页那句提示只说得出「设置暂时无法写入」，这里写得出是哪一种。
// 跟后台服务那行一样只进报告：检查页详情不认这个键、不上屏，检查结果也不跟着变（没登记多半是还没登录同步，
// 或者这台电脑没有 Node.js，那一项自己会说）。
const imageToolRegistrationNames: Readonly<Record<Exclude<XingmangImageMcpRegistrationState, 'notInstalled'>, string>> = {
  registered: '已登记',
  disabled: '已登记，但在该工具的设置里被关闭',
  foreign: '未登记：已有同名条目，不是本软件写入的',
  missing: '未登记',
  noConfig: '未登记：该工具还没有配置文件',
  unreadable: '未登记：配置文件无法读取或解析',
}

/** 这家工具没装过（配置文件夹不存在）时不写这一行。 */
export function imageToolRegistrationName(registration: XingmangImageMcpRegistration | null): string | null {
  if (!registration || registration.state === 'notInstalled') return null
  if (registration.state === 'missing' && registration.blocker) return `未登记：${configWriteBlockerReasons[registration.blocker]}`
  return imageToolRegistrationNames[registration.state]
}

function withImageToolRegistration(outcome: CheckOutcome, provider: ProviderId, roots: ProviderConfigRoots): CheckOutcome {
  const imageTool = imageToolRegistrationName(inspectXingmangImageMcpRegistration(provider, roots))
  return imageTool ? { ...outcome, details: { ...outcome.details, imageTool } } : outcome
}

function providerOutcome(provider: ProviderId, inspection: NativeConfigInspection, roots: ProviderConfigRoots, current?: ProviderRelayLine): CheckOutcome {
  const details: Record<string, boolean | number | string | null> = {
    exists: inspection.exists,
    hasApiKey: inspection.hasApiKey,
    matchesRelay: inspection.matchesRelay,
    model: inspection.model || null,
    baseUrl: safeUrlForDisplay(inspection.actualBaseUrl),
    fileCount: inspection.files.length,
    existingFileCount: inspection.files.filter((file) => file.exists).length,
    updatedAt: inspection.updatedAt,
  }
  inspection.files.forEach((file, index) => {
    details[`file${index + 1}`] = pathForDisplay(file.path, roots)
    // D78：老记事本存的中文，下次写回会成「�」。只进导出的报告给客服看，检查页详情不认这个键、不上屏。
    if (file.notUtf8) details[`file${index + 1}NotUtf8`] = true
  })
  if (inspection.matchesRelay && inspection.hasApiKey) {
    // 工具走的线路和星芒这会儿走的对不上（#941 第 2 节）：线路换了以后写失败的、客户自己改过配置所以没跟着
    // 改的。两条线路连的是同一个账号，工具照样能用，所以不算要留意的事（yoyo 10-8：线路的事不要太多提示），
    // 只在导出的报告里写清两边各是哪条；星芒下次跟着线路改配置时会改过来。
    const line = current ? providerRouteLine(current.siteId, provider, inspection.actualBaseUrl) : null
    if (current && line) details.routeLine = relayLineNames[line]
    if (current && !relayProviderBaseUrlEquals(inspection.actualBaseUrl, current.baseUrl)) details.currentRouteLine = relayLineNames[current.line]
    return { state: 'pass', summary: '已连接当前账号', details }
  }
  if (!inspection.exists) return { state: 'warn', summary: '尚无连接设置', details }
  // Codex 选了「DeepSeek 开放平台」（客户自带的 DeepSeek 密钥）：是客户自己选的来源，不算毛病。摘要就用来源牌那几个字，
  // 不另起一句；能不能用由配置框的「验证密钥」问 DeepSeek，这里不联网。
  if (provider === 'codex' && inspection.codexDeepSeek === true && inspection.hasApiKey) {
    details.source = 'deepseek'
    return { state: 'pass', summary: 'DeepSeek 开放平台', details }
  }
  if (!inspection.hasApiKey) return { state: 'fail', summary: '连接设置中没有密钥', details }
  return { state: 'fail', summary: '连接地址不属于当前账号', details }
}

const cliCheckCodes: readonly string[] = activeProviderIds.map((provider) => `CLI_${provider.toUpperCase()}`)

/**
 * 一个命令行工具都没装（只用 Codex 桌面端，它自带运行环境）时，Node.js、npm 没装只是
 * 「需留意」：首页运行环境卡这时也只写「可选 · 未安装」、不挂橙点（第二十七批 B），检查页
 * 却是两行红色「待处理」，状态栏和开机提示跟着数进去（已知7）。仍旧要提、不能不出：
 * Codex 桌面端的「星芒画图」要 Node.js。有一家装着、或者这次没查出来装没装的，照旧红。
 */
export function reconcileNodeRuntimeWithClis(items: DiagnosticItem[]): DiagnosticItem[] {
  const clis = items.filter((item) => cliCheckCodes.includes(item.code))
  if (clis.length === 0 || clis.some((item) => item.details?.installed !== false)) return items
  return items.map((item) => (item.code === 'RUNTIME_NODE' || item.code === 'RUNTIME_NPM')
    && item.state === 'fail' && item.details?.installed === false
    ? { ...item, state: 'warn' }
    : item)
}

export function buildToolChecks(context: DiagnosticsContext): CheckDefinition[] {
  const { dependencies, displayRoots, platform, arch, providerRoots, inspectProvider, toolSite, toolRoute, providerInspections, scanned, inspectTool } = context
  // 这台电脑打不开 Codex 桌面端（Linux）时首页没有它那张卡（renderer-v2 的 presentTools 看的是同一个开关），
  // 检查页再列「未安装 · 去处理」，点了跳到首页什么也找不到（Linux 首发盘点 C），所以不出这一项。
  const desktopSupported = platformCapabilitiesFor(platform, arch).codexDesktop.launch
  const probeDesktop = dependencies.inspectCodexDesktop ?? defaultInspectCodexDesktop
  const inspectDesktop = (signal: AbortSignal): Promise<DiagnosticToolStatus> => {
    const known = scanned ? scannedCodexDesktopStatus(scanned) : null
    return known ? Promise.resolve(known) : probeDesktop(signal)
  }

  return [
    ...(['node', 'npm', 'python'] as const).map<CheckDefinition>((tool) => ({
      code: `RUNTIME_${tool.toUpperCase()}`,
      title: runtimeCheckTitles[tool],
      run: async (signal) => {
        const status = await inspectTool(tool, signal)
        const required = tool !== 'python'
        return {
          state: status.installed ? 'pass' : required ? 'fail' : 'warn',
          summary: status.installed
            ? (status.version || '已安装')
            : status.xcodeLicensePending ? `未安装。${xcodeLicensePendingNotice('python3')}。`
              : status.commandLineToolsShim ? `未安装。${commandLineToolsShimNotice('python3')}。` : '未安装',
          details: { installed: status.installed, path: pathForDisplay(status.path, displayRoots) },
        }
      },
    })),
    {
      // 官方文档明说 Git for Windows 是 optional，所以缺了最重也只是「需留意」：
      // 把它判成待处理会让一个用不到 bash 的客户以为软件装坏了。要说的是
      // 「缺了会怎样」，文案在 git-runtime.ts（与插件市场那条共用）。
      code: 'RUNTIME_GIT',
      title: 'Git',
      run: async (signal) => {
        const status = await inspectTool('git', signal)
        return {
          state: status.installed ? 'pass' : 'warn',
          summary: status.installed
            ? (status.version || '已安装')
            : status.xcodeLicensePending
              ? `${xcodeLicensePendingNotice('git')}。${gitMissingImpact(platform)}。`
              : status.commandLineToolsShim
                ? `${commandLineToolsShimNotice('git')}。${gitMissingImpact(platform)}。`
                : gitMissingNotice(platform),
          details: {
            required: false,
            installed: status.installed,
            path: pathForDisplay(status.path, displayRoots),
          },
        }
      },
    },
    ...activeProviderIds.map<CheckDefinition>((provider) => ({
      code: `CLI_${provider.toUpperCase()}`,
      title: cliCatalog[provider].name,
      run: async (signal) => {
        const status = await inspectTool(provider, signal)
        return {
          state: status.installed ? 'pass' : 'warn',
          summary: status.installed ? (status.version || '已安装') : '未安装',
          details: { installed: status.installed, path: pathForDisplay(status.path, displayRoots) },
        }
      },
    })),
    ...(desktopSupported ? [{
      code: 'CODEX_DESKTOP',
      title: 'Codex 桌面端',
      run: async (signal: AbortSignal): Promise<CheckOutcome> => {
        const status = await inspectDesktop(signal)
        return {
          state: status.installed ? 'pass' : 'warn',
          summary: status.installed ? (status.running ? '已安装并正在运行' : '已安装，当前未运行') : '未安装',
          details: {
            installed: status.installed,
            running: status.running ?? false,
            path: pathOrIdentifierForDisplay(status.path, displayRoots),
          },
        }
      },
    } satisfies CheckDefinition] : []),
    ...activeProviderIds.map<CheckDefinition>((provider) => ({
      code: `PROVIDER_${provider.toUpperCase()}`,
      title: `${cliCatalog[provider].name} 连接设置`,
      run: () => {
        const inspection = providerInspections.get(provider) ?? inspectProvider(provider, providerRoots)
        // 「自动」还没定下来时不比：那时工具配置本来就不跟着迁。
        const current = toolRoute?.settled ? { siteId: toolSite.id, line: toolRoute.line, baseUrl: toolSite.providerBaseUrls[provider] } : undefined
        const outcome = withImageToolRegistration(providerOutcome(provider, inspection, displayRoots, current), provider, providerRoots)
        if (provider !== 'codex' || outcome.state !== 'pass') return outcome
        const daemon = inspectCodexDaemonAutoStart(providerRoots)
        const websockets = inspectCodexRelayWebsockets(toolSite.providerBaseUrls.codex, providerRoots)
        if (!daemon && !websockets) return outcome
        return {
          ...outcome,
          details: {
            ...outcome.details,
            ...(daemon ? { daemonAutoStart: codexDaemonAutoStartNames[daemon] } : {}),
            ...(websockets ? { responsesWebsocket: codexRelayWebsocketsName(websockets) } : {}),
          },
        }
      },
    })),
  ]
}
