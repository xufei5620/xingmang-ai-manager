import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { activeProviderIds, cliCatalog, providerIds, type ProviderId } from './catalog'
import type { ProviderConfigRoots } from './codex-home'
import { inspectHomeFolderTrust, type NativeConfigInspection, type ProviderAccountMode } from './config-files'
import { networkFailureMessages, type NetworkFailureReason } from './network-failure'
import { createRelayEndpointRoutingSnapshot, relaySiteProviderBaseUrlVariants, relaySites, requireRelaySite } from './relay-sites'
import {
  claudeSettingsProxyOutcome,
  claudeSettingsProxyVariables,
  clockSkewMs,
  clockSkewSummary,
  buildWindowsArmSummary,
  clearableEnvironmentOverrides,
  clockSyncGuidance,
  createDiagnosticsExport,
  describeRelayRouteChange,
  describeRelocationTarget,
  environmentAccountBaseUrls,
  environmentOverrideNames,
  findRelocatedFolders,
  homeFolderLeftoversOutcome,
  parseClashTunConfig,
  redactDiagnosticText,
  operatingSystemSummary,
  reconcileNodeRuntimeWithClis,
  relayNetworkPassSummary,
  relaySiteStatusProbeUrls,
  relayStatusProbeUrl,
  runDiagnostics,
  proxySettingsOutcome,
  type DiagnosticItem,
  type DiagnosticsReport,
  type DiagnosticsScanSnapshot,
  type DiagnosticToolId,
  type DiagnosticsDependencies,
  type DiagnosticsRelayRoute,
  type NodeTlsProbeInput,
} from './diagnostics'
import type { NodeTlsOutcome } from './certificate-trust-probe'
import { decodeShellSettingsBytes } from './diagnostics-override-checks'
import { imageToolRegistrationName } from './diagnostics-tool-checks'
import { readProjectInstructionsTemplate } from './project-instructions'
import { launchExcludedEnvironmentVariables, macosShellOverrideVariables } from './system-service'
import { valueReferences } from './type-only-imports.test-support'
import { claudePlatformSwitches } from './workspace-config-overrides'

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

function temporaryHome(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-diagnostics-'))
  temporaryDirectories.push(directory)
  return directory
}

function inspection(provider: ProviderId, home: string, apiKey: string): NativeConfigInspection {
  const extension = provider === 'codex' || provider === 'grok' ? 'toml' : 'json'
  return {
    baseUrl: provider === 'codex' || provider === 'grok'
      ? 'https://xm.solov.cc/v1'
      : 'https://xm.solov.cc',
    actualBaseUrl: provider === 'codex' || provider === 'grok'
      ? 'https://xm.solov.cc/v1?token=must-not-leak'
      : 'https://user:password@xm.solov.cc/?token=must-not-leak',
    exists: true,
    hasApiKey: true,
    matchesRelay: true,
    apiKey,
    model: 'gpt-5.6-sol',
    dataDirectory: path.join(home, `.${provider}`),
    dataDirectoryExists: true,
    files: [{ path: path.join(home, `.${provider}`, `config.${extension}`), exists: true }],
    updatedAt: '2026-07-24T00:00:00.000Z',
  }
}

// 两个站的状态接口正常时回的就是一小段 JSON（new-api 的 /api/status 形如
// { success, data }），测试只关心「是不是 JSON」，不关心字段。
function statusJson(headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ success: true, message: '', data: {} }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

function dependencies(home: string, apiKey = 'sk-super-secret-value'): DiagnosticsDependencies {
  return {
    app: { name: '星芒AI管理工具', version: '1.0.0', packaged: false },
    homeDirectory: home,
    platform: 'win32',
    arch: 'x64',
    release: '11.0.0',
    timeoutMs: 100,
    inspectAdministrator: async () => false,
    inspectElevationCapability: async () => 'unknown' as const,
    inspectPowerShell: async () => ({
      installed: true,
      version: '5.1.26100.1',
      path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    }),
    inspectTool: async (tool: DiagnosticToolId) => ({
      installed: true,
      version: `${tool} 1.0.0`,
      path: path.join(home, 'bin', `${tool}.exe`),
    }),
    inspectCodexDesktop: async () => ({
      installed: true,
      version: 'Codex',
      path: 'OpenAI.Codex_123!App',
      running: true,
    }),
    inspectProvider: (provider) => {
      const result = inspection(provider, home, apiKey)
      if (provider === 'codex') result.model = apiKey
      return result
    },
    fetch: async () => statusJson(),
    clashConfigPaths: [],
    env: {},
    // 绝不对生产站点真的握手（T12）。
    probeNodeTls: async () => ({ outcome: 'ok', version: 'v22.19.0' }),
  }
}

describe('diagnostics', () => {
  it('treats macOS as supported without probing Windows PowerShell', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    const inspectPowerShell = vi.fn(input.inspectPowerShell)
    input.platform = 'darwin'
    input.inspectPowerShell = inspectPowerShell

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'OPERATING_SYSTEM')).toMatchObject({
      state: 'pass',
      details: { supported: true },
    })
    expect(report.items.find((item) => item.code === 'SYSTEM_POWERSHELL')).toMatchObject({
      state: 'pass',
      summary: 'Mac 无需此项',
      details: { required: false, installed: null, path: null },
    })
    expect(inspectPowerShell).not.toHaveBeenCalled()
  })

  it('names the Mac chip from the hardware, not from the build that happens to run on it', async () => {
    const home = temporaryHome()
    const input = { ...dependencies(home), platform: 'darwin' as const, arch: 'x64', release: '22.6.0' }
    const operatingSystem = async (macRosetta?: boolean) => (await runDiagnostics({ ...input, macRosetta }))
      .items.find((item) => item.code === 'OPERATING_SYSTEM')

    expect(await operatingSystem()).toMatchObject({
      summary: 'macOS 13（Intel 处理器）',
      details: { supported: true, appArch: 'x64', rosetta: false },
    })
    expect(await operatingSystem(true)).toMatchObject({
      summary: 'macOS 13（Apple 芯片）',
      details: { supported: true, appArch: 'x64', rosetta: true },
    })
    // Rosetta 只在 Mac 上有；Windows 上的转换层由「电脑芯片」那一项说。
    expect((await runDiagnostics({ ...input, platform: 'win32', release: '10.0.22631', macRosetta: true }))
      .items.find((item) => item.code === 'OPERATING_SYSTEM')).toMatchObject({ summary: 'Windows 11（64 位）', details: { supported: true } })
  })

  it('names the terminal program Linux will open tools in, and fails with a fix when there is none', async () => {
    const home = temporaryHome()
    const inspectPowerShell = vi.fn(dependencies(home).inspectPowerShell)
    const found = await runDiagnostics({
      ...dependencies(home),
      platform: 'linux',
      inspectPowerShell,
      findLinuxTerminal: () => ({ id: 'deepin-terminal', label: '深度终端', executable: '/usr/bin/deepin-terminal' }),
    })
    const missing = await runDiagnostics({ ...dependencies(home), platform: 'linux', findLinuxTerminal: () => null })

    expect(found.items.find((item) => item.code === 'SYSTEM_POWERSHELL')).toMatchObject({
      state: 'pass',
      summary: '可用，将使用「深度终端」打开工具',
      details: { required: true, installed: true, terminal: 'deepin-terminal', path: expect.stringContaining('deepin-terminal') },
    })
    const failed = missing.items.find((item) => item.code === 'SYSTEM_POWERSHELL')
    expect(failed).toMatchObject({ state: 'fail', details: { installed: false, terminal: null, path: null } })
    expect(failed?.summary).toContain('应用商店')
    expect(failed?.summary).not.toContain('Mac')
    expect(inspectPowerShell).not.toHaveBeenCalled()
  })

  // Linux 上打不开 Codex 桌面端，首页没有它那张卡；检查页也不出这一项，免得「去处理」跳到首页什么也找不到（Linux 首发盘点 C）。
  it('leaves the Codex desktop app out where this computer cannot open it', async () => {
    const home = temporaryHome()
    const inspectCodexDesktop = vi.fn(dependencies(home).inspectCodexDesktop!)
    const codes = async (platform: NodeJS.Platform, arch: string) => (await runDiagnostics({
      ...dependencies(home),
      platform,
      arch,
      inspectCodexDesktop,
      findLinuxTerminal: () => null,
    })).items.map((item) => item.code)

    expect(await codes('linux', 'x64')).not.toContain('CODEX_DESKTOP')
    expect(await codes('linux', 'arm64')).not.toContain('CODEX_DESKTOP')
    expect(inspectCodexDesktop).not.toHaveBeenCalled()
    expect(await codes('win32', 'x64')).toContain('CODEX_DESKTOP')
    expect(await codes('darwin', 'arm64')).toContain('CODEX_DESKTOP')
  })

  it('explains an ARM laptop in plain words only when the chip is ARM', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    expect((await runDiagnostics(input)).items.some((item) => item.code === 'WINDOWS_ARM')).toBe(false)
    input.windowsProcessor = 'x64'
    expect((await runDiagnostics(input)).items.some((item) => item.code === 'WINDOWS_ARM')).toBe(false)

    input.windowsProcessor = 'arm64'
    const inspectExecutableMachine = vi.fn(async () => 'arm64' as const)
    input.inspectExecutableMachine = inspectExecutableMachine
    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'WINDOWS_ARM')
    expect(item).toMatchObject({ title: '电脑芯片', state: 'pass', details: { nodeMachine: 'arm64', appArch: 'x64' } })
    expect(item?.summary).toContain('Node.js 已是 ARM 版')
    expect(item?.summary).toContain('星芒目前仅提供普通电脑版')
    expect(item?.summary).not.toMatch(/arm64|x64|x86|模拟/i)
    expect(inspectExecutableMachine).toHaveBeenCalledWith(path.join(home, 'bin', 'node.exe'))

    input.platform = 'darwin'
    expect((await runDiagnostics(input)).items.some((entry) => entry.code === 'WINDOWS_ARM')).toBe(false)
  })

  it('words the ARM notice for a missing, an emulated and an unknown Node.js', () => {
    expect(buildWindowsArmSummary({ nodeInstalled: false, nodeMachine: null, appArch: 'arm64' }))
      .toBe('本机为 ARM 芯片，安装 Node.js 时将自动安装 ARM 版，此后安装的工具运行更快、更省电')
    expect(buildWindowsArmSummary({ nodeInstalled: true, nodeMachine: 'x64', appArch: 'arm64' }))
      .toContain('现有的 Node.js 为普通电脑版本，工具可正常使用')
    expect(buildWindowsArmSummary({ nodeInstalled: true, nodeMachine: null, appArch: 'arm64' })).toBe('本机为 ARM 芯片')
    for (const nodeMachine of [null, 'x64', 'arm64', 'x86'] as const) {
      expect(buildWindowsArmSummary({ nodeInstalled: true, nodeMachine, appArch: 'x64' })).not.toMatch(/arm64|x64|x86/i)
    }
  })

  it('names the Linux distribution and counts Linux as supported now that it has its own build', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.platform = 'linux'
    input.arch = 'arm64'
    input.readLinuxSystemName = async () => 'Ubuntu 24.04.1 LTS'

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'OPERATING_SYSTEM')).toMatchObject({
      state: 'pass',
      summary: 'Ubuntu 24.04.1 LTS（ARM 芯片）',
      details: { supported: true },
    })
  })

  it('still says Linux when the distribution cannot be read', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.platform = 'linux'
    input.arch = 'x64'
    input.readLinuxSystemName = async () => { throw new Error('unreadable') }

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'OPERATING_SYSTEM')).toMatchObject({ state: 'pass', summary: 'Linux（64 位）' })
  })

  it('continues to mark unrecognized operating systems as unsupported', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.platform = 'freebsd'

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'OPERATING_SYSTEM')).toMatchObject({
      state: 'warn',
      details: { supported: false },
    })
  })

  it('runs isolated checks without exposing provider keys or config contents', async () => {
    const home = temporaryHome()
    const apiKey = 'sk-super-secret-value'
    const report = await runDiagnostics(dependencies(home, apiKey))
    const serialized = JSON.stringify(report)

    expect(report.counts.error).toBe(0)
    expect(report.items.some((item) => item.code === 'CLI_CODEX' && item.state === 'pass')).toBe(true)
    expect(report.items.some((item) => item.code === 'PROVIDER_CODEX' && item.state === 'pass')).toBe(true)
    expect(serialized).not.toContain(apiKey)
    expect(serialized).not.toContain('must-not-leak')
    expect(serialized).not.toContain('user:password')
    expect(serialized).not.toContain(home)
  })

  // Gemini CLI 下线（2026-10-14）：检查页不再给它单列「装没装」「连接设置」两项。
  it('checks the installation and connection settings of the active CLIs only', async () => {
    const report = await runDiagnostics(dependencies(temporaryHome()))
    const codes = report.items.map((item) => item.code)

    for (const provider of activeProviderIds) {
      expect(codes).toContain(`CLI_${provider.toUpperCase()}`)
      expect(codes).toContain(`PROVIDER_${provider.toUpperCase()}`)
    }
    expect(codes).not.toContain('CLI_GEMINI')
    expect(codes).not.toContain('PROVIDER_GEMINI')
    expect(report.items.filter((item) => item.title.includes('Gemini'))).toEqual([])
  })

  // 检查页和导出的报告都照这个次序列出各项（#1070 第 9 步把检查项按类别拆进几个文件时钉住它）。
  it('lists every check in a fixed order with fixed titles', async () => {
    const home = temporaryHome()
    const everything: DiagnosticsDependencies = {
      ...dependencies(home),
      windowsProcessor: 'arm64',
      inspectExecutableMachine: async () => 'arm64',
      documentsDirectory: path.join(home, 'Documents'),
      inspectDocuments: () => ({ state: 'writable' }),
      probeAiOutput: async () => undefined,
      accelerationBundle: 'intact',
      lookupHost: async () => ['104.16.1.1'],
      lookupHostWithPublicDns: async () => ['104.16.1.1'],
      resolveSystemProxy: async () => 'DIRECT',
      fetchThroughSystemProxy: async () => statusJson(),
      fetchDirect: async () => statusJson(),
    }
    const listed = (report: DiagnosticsReport) => report.items.map((item) => [item.code, item.title])
    const tools = (prefix: string, suffix = '') => activeProviderIds
      .map((provider) => [`${prefix}_${provider.toUpperCase()}`, `${cliCatalog[provider].name}${suffix}`])

    expect(listed(await runDiagnostics(everything))).toEqual([
      ['APP_RUNTIME', '星芒版本'],
      ['OPERATING_SYSTEM', '操作系统'],
      ['WINDOWS_ARM', '电脑芯片'],
      ['ADMINISTRATOR', '运行权限'],
      ['SYSTEM_POWERSHELL', '打开工具使用的命令窗口'],
      ['RUNTIME_NODE', 'Node.js'],
      ['RUNTIME_NPM', 'Node.js 自带的安装组件'],
      ['RUNTIME_PYTHON', 'Python'],
      ['RUNTIME_GIT', 'Git'],
      ...tools('CLI'),
      ['CODEX_DESKTOP', 'Codex 桌面端'],
      ...tools('PROVIDER', ' 连接设置'),
      ['XINGMANG_NETWORK', '星芒 AI 网络'],
      ['CERTIFICATE_TRUST', '安全证书'],
      ['RELAY_DNS', '域名解析服务（DNS）'],
      ['DISK_SPACE', '磁盘空间'],
      ['DOCUMENTS_WRITABLE', '「文档」文件夹是否可写入'],
      ['AI_OUTPUT', 'AI 作品保存位置'],
      ['ACCELERATION_BUNDLE', '加速功能'],
      ['FOLDER_RELOCATED', '文件夹位置'],
      ['CLASH_VERGE_TUN', '代理软件的全局接管模式'],
      ['PROXY_ENVIRONMENT', '电脑中的代理设置'],
      ['SYSTEM_PROXY_SOFTWARE', '其他代理软件'],
      ['PROVIDER_ENVIRONMENT_OVERRIDE', '电脑中另行设置的工具地址或密钥'],
      ['WORKSPACE_CONFIG_OVERRIDE', '项目文件夹中的设置'],
      ['CODEX_DOTENV', 'Codex 文件夹中的额外设置'],
      ['CLAUDE_BYPASS_PERMISSIONS', 'Claude Code 执行命令前是否征求确认'],
      ['HOME_FOLDER_LEFTOVERS', '个人文件夹中早期遗留的设置'],
    ])
    // Mac 上没有「电脑芯片」和「文档」那两项，其余次序不变。
    const mac = (await runDiagnostics({ ...everything, platform: 'darwin' })).items.map((item) => item.code)
    expect(mac).toEqual(listed(await runDiagnostics(everything)).map(([code]) => code)
      .filter((code) => code !== 'WINDOWS_ARM' && code !== 'DOCUMENTS_WRITABLE'))
  })

  it('inspects providers and Codex dotenv through provider roots', async () => {
    const userHome = temporaryHome()
    const codexHome = path.join(path.dirname(userHome), `${path.basename(userHome)}-custom-codex`)
    temporaryDirectories.push(codexHome)
    fs.mkdirSync(codexHome, { recursive: true })
    fs.writeFileSync(path.join(codexHome, '.env'), 'OPENAI_API_KEY=sk-hidden\n')
    const input = dependencies(userHome)
    const providerRoots: ProviderConfigRoots = { userHome, codexHome }
    const inspected: Array<{ provider: ProviderId, roots: ProviderConfigRoots }> = []
    const inspectProvider = (provider: ProviderId, roots: ProviderConfigRoots) => {
      inspected.push({ provider, roots })
      return inspection(provider, provider === 'codex' ? roots.codexHome : roots.userHome, 'sk-hidden')
    }

    const report = await runDiagnostics({
      ...input,
      providerRoots,
      inspectProvider,
    })

    // 下线的 Gemini CLI 也照读：它的 Key 还在本机配置里，导出的报告里一样要遮掉。
    expect(inspected).toHaveLength(4)
    expect(inspected.map(({ provider }) => provider).sort()).toEqual(['claude', 'codex', 'gemini', 'grok'])
    expect(inspected.every(({ roots }) => roots === providerRoots)).toBe(true)
    expect(report.items.find((item) => item.code === 'CODEX_DOTENV')).toMatchObject({
      state: 'warn',
      details: { exists: true, path: '[CODEX_HOME]/.env', fix: 'set-aside-codex-dotenv' },
    })
    expect(report.items.find((item) => item.code === 'PROVIDER_CODEX')?.details?.file1)
      .toBe('[CODEX_HOME]/.codex/config.toml')
    expect(report.items.find((item) => item.code === 'PROVIDER_CLAUDE')?.details?.file1)
      .toBe('~/.claude/config.json')
  })

  // D78：老记事本存的中文，下次写回会成「�」。只进导出的报告给客服看，检查页照常通过、结论不变。
  it('marks a tool config that is not UTF-8 for the exported report without changing the verdict', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.inspectProvider = (provider) => {
      const base = inspection(provider, home, 'sk-test')
      return provider === 'claude' ? { ...base, files: [{ ...base.files[0], notUtf8: true }] } : base
    }

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'PROVIDER_CLAUDE'))
      .toMatchObject({ state: 'pass', summary: '已连接当前账号', details: { file1NotUtf8: true } })
    expect(report.items.find((item) => item.code === 'PROVIDER_CODEX')?.details).not.toHaveProperty('file1NotUtf8')
    expect(createDiagnosticsExport(report, { userHome: home })).toContain('"file1NotUtf8": true')
  })

  // Codex 选了「DeepSeek 开放平台」（客户自带的 DeepSeek 密钥）：不算「地址不属于当前账号」，检查页照常通过；
  // 别的工具指去同一个地址照旧算不对。
  it('passes Codex on the DeepSeek platform as the source the customer chose', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.inspectProvider = (provider) => ({
      ...inspection(provider, home, 'sk-test'),
      ...(provider === 'codex' || provider === 'claude' ? { matchesRelay: false, actualBaseUrl: 'https://api.deepseek.com' } : {}),
      ...(provider === 'codex' ? { codexDeepSeek: true } : {}),
    })

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'PROVIDER_CODEX'))
      .toMatchObject({ state: 'pass', summary: 'DeepSeek 开放平台', details: { source: 'deepseek' } })
    expect(report.items.find((item) => item.code === 'PROVIDER_CLAUDE')).toMatchObject({ state: 'fail', summary: '连接地址不属于当前账号' })
    expect(createDiagnosticsExport(report, { userHome: home })).not.toContain('sk-test')
  })

  // #941 第 2 节：工具配置里写的地址和星芒这会儿走的线路对不上时，导出的报告里写清两边各是哪条。两条线路连的
  // 是同一个账号，所以检查页照常算通过，不提醒（yoyo 10-8：线路的事不要太多提示）。
  describe('tool connection settings against the current line', () => {
    const directSite = createRelayEndpointRoutingSnapshot({ solov: 'direct' }).resolve('solov')
    const primarySite = createRelayEndpointRoutingSnapshot({ solov: 'primary' }).resolve('solov')

    function onLine(line: 'direct' | 'primary', settled: boolean, codexBaseUrl: string) {
      const home = temporaryHome()
      const input = dependencies(home)
      const site = line === 'direct' ? directSite : primarySite
      input.relaySite = site
      input.relayRoute = { line, automatic: true, settled, primarySite, reportLineFailure: vi.fn() }
      input.inspectProvider = (provider) => ({
        ...inspection(provider, home, 'sk-test'),
        actualBaseUrl: provider === 'codex' ? codexBaseUrl : site.providerBaseUrls[provider],
      })
      return input
    }

    function codexItem(report: Awaited<ReturnType<typeof runDiagnostics>>) {
      return report.items.find((item) => item.code === 'PROVIDER_CODEX')
    }

    it('passes when a tool still points at the other line and names both lines for the report', async () => {
      const item = codexItem(await runDiagnostics(onLine('direct', true, primarySite.providerBaseUrls.codex)))

      expect(item).toMatchObject({
        state: 'pass',
        summary: '已连接当前账号',
        details: { matchesRelay: true, routeLine: '线路1', currentRouteLine: '线路2' },
      })
      // 两条线路的名字里都不带地址，导出的报告照常可以发给客服。
      expect(`${item?.details?.routeLine} ${item?.details?.currentRouteLine}`).not.toMatch(/https?:|solov/)
    })

    it('passes and names the line when the tool already uses the current one', async () => {
      for (const line of ['direct', 'primary'] as const) {
        const site = line === 'direct' ? directSite : primarySite
        const item = codexItem(await runDiagnostics(onLine(line, true, `${site.providerBaseUrls.codex}/`)))

        expect(item).toMatchObject({ state: 'pass', summary: '已连接当前账号', details: { routeLine: line === 'direct' ? '线路2' : '线路1' } })
        expect(item?.details).not.toHaveProperty('currentRouteLine')
      }
    })

    it('names the legacy account lines by the same entries: default is line 1, direct is line 2', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      const legacyPrimary = requireRelaySite('solov-api', 'primary')
      const legacyDirect = requireRelaySite('solov-api', 'direct')
      input.relaySite = legacyDirect
      input.relayRoute = { line: 'direct', automatic: true, settled: true, primarySite: legacyPrimary, reportLineFailure: vi.fn() }
      input.inspectProvider = (provider) => ({ ...inspection(provider, home, 'sk-test'), actualBaseUrl: legacyPrimary.providerBaseUrls[provider] })

      const item = codexItem(await runDiagnostics(input))

      expect(item).toMatchObject({ state: 'pass', details: { routeLine: '线路1', currentRouteLine: '线路2' } })
    })

    it('does not compare while auto has not settled on a line yet', async () => {
      const item = codexItem(await runDiagnostics(onLine('direct', false, primarySite.providerBaseUrls.codex)))

      expect(item).toMatchObject({ state: 'pass', summary: '已连接当前账号' })
      expect(item?.details).not.toHaveProperty('routeLine')
    })

    // xm 三线路：工具配置跟的是工具线路，和管理工具自己走的那条可以不一样，比的是前者。
    it('compares against the tool line when it differs from the line the app uses', async () => {
      const input = onLine('direct', true, primarySite.providerBaseUrls.codex)
      input.toolRoute = { site: primarySite, route: { line: 'primary', automatic: true, settled: true, primarySite } }

      const item = codexItem(await runDiagnostics(input))

      expect(item).toMatchObject({ state: 'pass', summary: '已连接当前账号', details: { routeLine: '线路1' } })
      expect(item?.details).not.toHaveProperty('currentRouteLine')
    })

    it('does not compare when the run is not told which line the app is on', async () => {
      const input = onLine('direct', true, primarySite.providerBaseUrls.codex)
      delete input.relayRoute

      const item = codexItem(await runDiagnostics(input))

      expect(item).toMatchObject({ state: 'pass', summary: '已连接当前账号' })
      expect(item?.details).not.toHaveProperty('routeLine')
    })

    it('names only the current line for a retired address of it without guessing which line it is on', async () => {
      const [retired] = relaySiteProviderBaseUrlVariants('solov', 'codex')
        .filter((variant) => variant.endpointId === 'direct' && variant.baseUrl !== directSite.providerBaseUrls.codex)
      expect(retired).toBeDefined()

      const item = codexItem(await runDiagnostics(onLine('direct', true, retired.baseUrl)))

      expect(item).toMatchObject({ state: 'pass', summary: '已连接当前账号', details: { currentRouteLine: '线路2' } })
      expect(item?.details).not.toHaveProperty('routeLine')
    })
  })

  it('flags project folder settings that override the current account, without values', async () => {
    // macOS 的临时目录经过 /var → /private/var 这条符号链接，bounded 读法会拒读。
    const home = fs.realpathSync.native(temporaryHome())
    const workspace = path.join(home, 'work', 'app')
    fs.mkdirSync(path.join(workspace, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(workspace, '.claude', 'settings.local.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://elsewhere.example', ANTHROPIC_AUTH_TOKEN: 'sk-project-secret' },
    }))
    const input = dependencies(home)
    input.platform = process.platform
    input.workspace = workspace
    input.claudeManagedDirectory = path.join(home, 'managed')

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'WORKSPACE_CONFIG_OVERRIDE')

    expect(item).toMatchObject({
      title: '项目文件夹中的设置',
      state: 'fail',
      details: {
        workspace: '~/work/app',
        count: 1,
        file1: 'Claude Code · .claude/settings.local.json：ANTHROPIC_BASE_URL、ANTHROPIC_AUTH_TOKEN',
      },
    })
    expect(item?.summary).toContain('将导致 Claude Code 不使用当前账号')
    expect(JSON.stringify(item)).not.toContain('elsewhere.example')
    expect(JSON.stringify(item)).not.toContain('sk-project-secret')
  })

  it('still checks managed settings before any project folder was chosen', async () => {
    const home = fs.realpathSync.native(temporaryHome())
    const managed = path.join(home, 'managed')
    fs.mkdirSync(managed, { recursive: true })
    fs.writeFileSync(path.join(managed, 'managed-settings.json'), JSON.stringify({ apiKeyHelper: 'company-helper' }))
    const input = dependencies(home)
    input.platform = process.platform
    input.claudeManagedDirectory = managed

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'WORKSPACE_CONFIG_OVERRIDE')

    expect(item?.state).toBe('warn')
    expect(item?.summary).toBe('本机存在统一下发的设置，可能导致 Claude Code 不使用当前账号，请联系电脑管理员处理')
    expect(item?.details?.workspace).toBeUndefined()
  })

  // xm 三线路 C16 曾在这里提醒：客户在 Gemini 里选过「Don't trust」的文件夹，Gemini 不读当前账号那份设置。
  // Gemini CLI 下线（2026-10-14）后星芒不再管它的账号，这条提醒一起拿掉。
  it('no longer warns about a project folder the user told the retired Gemini CLI not to trust', async () => {
    const home = fs.realpathSync.native(temporaryHome())
    const workspace = path.join(home, 'work', 'app')
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true })
    fs.writeFileSync(path.join(home, '.gemini', 'trustedFolders.json'), JSON.stringify({ [workspace]: 'DO_NOT_TRUST' }))
    const input = dependencies(home)
    input.platform = process.platform
    input.workspace = workspace
    input.claudeManagedDirectory = path.join(home, 'managed')

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'WORKSPACE_CONFIG_OVERRIDE')

    expect(item).toMatchObject({
      state: 'pass',
      summary: '项目文件夹中没有会覆盖当前账号的设置',
      details: { workspace: '~/work/app', count: 0 },
    })
    expect(JSON.stringify(item)).not.toContain('Gemini')
  })

  // 星芒打开 Codex 时带 --no-daemon；客户自己敲 codex 时后台服务开着，换线路后旧对话可能还走原来的地址。
  // 只进导出的报告给客服看，检查页照常通过。
  it('notes in the report whether the Codex background server starts on its own', async () => {
    const home = fs.realpathSync.native(temporaryHome())
    const input = dependencies(home)
    const codexItem = async () => (await runDiagnostics(input)).items.find((entry) => entry.code === 'PROVIDER_CODEX')

    expect((await codexItem())?.details).not.toHaveProperty('daemonAutoStart')
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true })
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[features]\ndaemon_auto_start = true\n')
    expect(await codexItem()).toMatchObject({ state: 'pass', details: { daemonAutoStart: '开' } })
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[features]\ndaemon_auto_start = false\n')
    expect((await codexItem())?.details?.daemonAutoStart).toBe('关')
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.6-sol"\n')
    expect((await codexItem())?.details?.daemonAutoStart).toBe('未设置（0.157 起默认开启）')

    input.inspectProvider = (provider) => ({ ...inspection(provider, home, 'sk-test'), matchesRelay: provider !== 'codex' })
    expect((await codexItem())?.details).not.toHaveProperty('daemonAutoStart')
  })

  // 长连接时 Codex 每轮只传新增的那段；关着或没写时每轮都重新上传整段对话。客户说 Codex 慢、上传多时客服先看这一行。
  // 跟后台服务那行一样只进报告，检查页照常通过；不是星芒自己那张连接表时不说。
  it('notes in the report whether Codex may use the relay websocket for the current model', async () => {
    const home = fs.realpathSync.native(temporaryHome())
    const input = dependencies(home)
    const codexItem = async () => (await runDiagnostics(input)).items.find((entry) => entry.code === 'PROVIDER_CODEX')
    const configPath = path.join(home, '.codex', 'config.toml')
    const relayConfig = (model: string, websockets: string) => [
      `model = "${model}"`,
      'model_provider = "XingmangAI"',
      '[model_providers.XingmangAI]',
      'name = "OpenAI"',
      'base_url = "https://xm.solov.cc/v1"',
      'wire_api = "responses"',
      ...(websockets ? [`supports_websockets = ${websockets}`] : []),
      '',
    ].join('\n')

    expect((await codexItem())?.details).not.toHaveProperty('responsesWebsocket')
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true })
    fs.writeFileSync(configPath, relayConfig('gpt-5.6-sol', 'true'))
    expect(await codexItem()).toMatchObject({ state: 'pass', details: { responsesWebsocket: '开' } })
    fs.writeFileSync(configPath, relayConfig('gpt-5.6-sol', 'false'))
    expect((await codexItem())?.details?.responsesWebsocket).toBe('关（当前是 GPT 型号：每轮都会重新上传整段对话）')
    fs.writeFileSync(configPath, relayConfig('gpt-5.6-sol', ''))
    expect((await codexItem())?.details?.responsesWebsocket).toBe('未设置（命令行当关处理：每轮都会重新上传整段对话）')
    fs.writeFileSync(configPath, relayConfig('claude-opus-5-5', 'false'))
    expect((await codexItem())?.details?.responsesWebsocket).toBe('关（当前不是 GPT 型号，本来就不走长连接）')
    fs.writeFileSync(configPath, relayConfig('gpt-5.6-sol', 'true').replace('https://xm.solov.cc/v1', 'https://other-relay.example/v1'))
    expect((await codexItem())?.details).not.toHaveProperty('responsesWebsocket')

    fs.writeFileSync(configPath, relayConfig('gpt-5.6-sol', 'true'))
    input.inspectProvider = (provider) => ({ ...inspection(provider, home, 'sk-test'), matchesRelay: provider !== 'codex' })
    expect((await codexItem())?.details).not.toHaveProperty('responsesWebsocket')
  })

  // 客户说「AI 不会画图」时客服先看这一行：画图工具在这家工具里登记上没有、没登记是为什么（「星芒画图 skill 优化需求」A4）。
  // 跟上面两行一样只进导出的报告，检查结果不跟着变；这家工具没装过（没有配置文件夹）时不写。
  it('notes in the report whether the image tool is registered in each tool, and why not', async () => {
    const home = fs.realpathSync.native(temporaryHome())
    const input = dependencies(home)
    const item = async (provider: ProviderId) => (await runDiagnostics(input)).items.find((entry) => entry.code === `PROVIDER_${provider.toUpperCase()}`)
    const script = path.join(home, '.agents', 'skills', 'images', 'scripts', 'mcp-server.mjs')
    const entry = `[mcp_servers.xingmang-image]\ncommand = ${JSON.stringify(path.join(home, 'node'))}\nargs = [${JSON.stringify(script)}]\n`

    for (const provider of activeProviderIds) expect((await item(provider))?.details, provider).not.toHaveProperty('imageTool')

    fs.mkdirSync(path.join(home, '.codex'))
    fs.mkdirSync(path.join(home, '.claude'))
    fs.mkdirSync(path.join(home, '.grok'))
    expect(await item('codex')).toMatchObject({ state: 'pass', details: { imageTool: '未登记：该工具还没有配置文件' } })
    expect(await item('claude')).toMatchObject({ state: 'pass', details: { imageTool: '未登记' } })

    const codexConfig = path.join(home, '.codex', 'config.toml')
    fs.writeFileSync(codexConfig, 'model = "gpt-5.6-sol"\n')
    expect((await item('codex'))?.details?.imageTool).toBe('未登记')
    fs.writeFileSync(codexConfig, `model = "gpt-5.6-sol"\n${entry}`)
    expect(await item('codex')).toMatchObject({ state: 'pass', details: { imageTool: '已登记' } })
    fs.writeFileSync(codexConfig, `model = "gpt-5.6-sol"\n${entry}enabled = false\n`)
    expect((await item('codex'))?.details?.imageTool).toBe('已登记，但在该工具的设置里被关闭')
    fs.writeFileSync(codexConfig, 'model = "gpt-5.6-sol"\n[mcp_servers.xingmang-image]\ncommand = "npx"\nargs = ["some-image-server"]\n')
    expect((await item('codex'))?.details?.imageTool).toBe('未登记：已有同名条目，不是本软件写入的')
    fs.writeFileSync(path.join(home, '.grok', 'config.toml'), 'model = [unclosed\n')
    expect((await item('grok'))?.details?.imageTool).toBe('未登记：配置文件无法读取或解析')
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'xingmang-image': { type: 'stdio', command: path.join(home, 'node'), args: [script] } } }))
    expect((await item('claude'))?.details?.imageTool).toBe('已登记')

    // 说得出为什么写不进去的两种（D15），用的就是那半句原话。
    expect(imageToolRegistrationName({ state: 'missing', blocker: 'readOnly' })).toBe('未登记：该文件已被设为只读')
    expect(imageToolRegistrationName({ state: 'missing', blocker: 'adminOwned' })).toBe('未登记：该工具的设置文件夹归电脑管理员所有')
    expect(imageToolRegistrationName({ state: 'notInstalled' })).toBeNull()
    expect(imageToolRegistrationName(null)).toBeNull()

    // 连接设置对不上当前账号时照样写：画图工具登记没登记和接的是哪个账号是两回事。
    input.inspectProvider = (provider) => ({ ...inspection(provider, home, 'sk-test'), matchesRelay: false })
    expect(await item('claude')).toMatchObject({ state: 'fail', details: { imageTool: '已登记' } })
  })

  it('rejects failed relay responses and refuses automatic redirects', async () => {
    const home = temporaryHome()
    const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }))
    const input = dependencies(home)
    input.fetch = fetchImpl

    const report = await runDiagnostics(input)

    expect(fetchImpl).toHaveBeenCalledWith('https://xm.solov.cc/api/status', expect.objectContaining({
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
    }))
    const network = report.items.find((item) => item.code === 'XINGMANG_NETWORK')
    expect(network).toMatchObject({ state: 'fail', details: { status: 503 } })
    expect(network?.summary).toContain('HTTP 503')
    // 网络本身通了，所以这一条不该建议用户换网络。
    expect(network?.summary).not.toMatch(/换一个网络|更换网络/)
  })

  describe('XINGMANG_NETWORK failure reasons', () => {
    const cases: readonly { label: string; error: unknown; reason: NetworkFailureReason }[] = [
      {
        label: 'a name that does not resolve',
        error: new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND xm.solov.cc'), { code: 'ENOTFOUND' }) }),
        reason: 'dns',
      },
      {
        label: 'a connection the network cut',
        error: new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }),
        reason: 'refused',
      },
      {
        label: 'a request that never answered',
        error: new TypeError('fetch failed', { cause: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) }),
        reason: 'timeout',
      },
      {
        label: 'a certificate the gateway replaced',
        error: new Error('net::ERR_CERT_AUTHORITY_INVALID'),
        reason: 'tls',
      },
      {
        label: 'a certificate whose dates do not line up',
        error: new Error('net::ERR_CERT_DATE_INVALID'),
        reason: 'certDate',
      },
      {
        label: 'a captive portal redirect refused by redirect:error',
        error: new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
        reason: 'intercepted',
      },
    ]

    it.each(cases)('reports $label in Chinese and keeps the upstream text out of the report', async ({ error, reason }) => {
      const home = temporaryHome()
      const input = dependencies(home)
      const log = vi.fn()
      input.fetch = vi.fn(async () => { throw error })
      input.log = log

      const report = await runDiagnostics(input)

      const network = report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      expect(network).toMatchObject({
        state: 'fail',
        summary: networkFailureMessages[reason],
        details: { endpoint: 'https://xm.solov.cc/api/status', reason },
      })
      // 英文原文只进 runtime.jsonl，不进上屏（也会被导出）的报告。
      expect(JSON.stringify(network)).not.toMatch(/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ERR_CERT|unexpected redirect/)
      expect(log).toHaveBeenCalledWith(
        'warn',
        'diagnostics.network.failed',
        expect.stringContaining(reason),
        expect.objectContaining({ reason, raw: expect.any(String) }),
      )
      expect(log.mock.calls[0][3].raw).not.toBe('')
    })

    // 第四十三批 B：检查页按查的是哪个站认出「换一条线路」救不救得回来。备用直连上又失败的，
    // 查的仍是同一个站，检查页把人带回同一行线路设置，可以换回默认线路。
    it('names the probed site on a connection failure, on either line of that site', async () => {
      const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
      const historical = relaySites.find((site) => site.accountBackend === 'sub2api')
      const cases = [
        { site: undefined, endpoint: 'https://xm.solov.cc/api/status', siteId: 'solov' },
        { site: createRelayEndpointRoutingSnapshot({ solov: 'direct' }).resolve('solov'), endpoint: 'https://xm-direct.solov.cc/api/status', siteId: 'solov' },
        { site: historical, endpoint: 'https://api.solov.cc/api/v1/settings/public', siteId: 'solov-api' },
      ]
      for (const { site, endpoint, siteId } of cases) {
        const input = dependencies(temporaryHome())
        input.relaySite = site
        input.fetch = vi.fn(async () => { throw refused })

        const report = await runDiagnostics(input)

        expect(report.items.find((item) => item.code === 'XINGMANG_NETWORK')).toMatchObject({
          state: 'fail',
          summary: networkFailureMessages.refused,
          details: { endpoint, reason: 'refused', siteId },
        })
      }
    })

    // 当地网络切断一条线路时，请求常常发出去就没人回。以前这算检查自己出错（「检查超时」），
    // 检查页认不出这是连不上，也就给不了换线路的出路。
    it('reports a probe that never answers as a connection timeout of the probed site', async () => {
      const input = dependencies(temporaryHome())
      input.timeoutMs = 20
      input.fetch = vi.fn(async () => await new Promise<Response>(() => undefined))

      const report = await runDiagnostics(input)

      const network = report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      expect(network).toMatchObject({
        state: 'fail',
        summary: networkFailureMessages.timeout,
        details: { endpoint: 'https://xm.solov.cc/api/status', reason: 'timeout', siteId: 'solov' },
      })
      expect(network?.summary).not.toBe('检查超时')
    })

    // 回完了话、卡在问加速开没开（要排在正开关加速的后面）：网络是通的，不能说成连接超时、
    // 把人带去换线路，照旧是检查自己超时。
    it('keeps a plain check timeout when the probe answered but the acceleration lookup stalls', async () => {
      const input = dependencies(temporaryHome())
      input.fetch = vi.fn(async () => statusJson())
      input.inspectAccelerationActive = async () => await new Promise<boolean>(() => undefined)

      const report = await runDiagnostics(input)

      const network = report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      expect(network).toMatchObject({ state: 'error', summary: '检查超时' })
      expect(network?.details).not.toHaveProperty('siteId')
    })

    // #302 的误报：站点根路径本来就是网页前端，正常时也回 text/html。探测改打
    // 本来就回 JSON 的状态接口后，根路径长什么样不再影响结论。
    it('passes a healthy site whose home page is a web page but whose status endpoint answers JSON', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      const fetchImpl = vi.fn(async (url: string | URL | Request) => String(url) === 'https://xm.solov.cc/api/status'
        ? statusJson()
        : new Response('<!doctype html><title>星芒AI</title>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }))
      input.fetch = fetchImpl

      const report = await runDiagnostics(input)

      expect(report.items.find((item) => item.code === 'XINGMANG_NETWORK')).toMatchObject({
        state: 'pass',
        summary: '可连接星芒服务',
      })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(fetchImpl.mock.calls[0][0]).toBe('https://xm.solov.cc/api/status')
    })

    it('says the relay is reached directly while acceleration is on', async () => {
      const input = dependencies(temporaryHome())
      input.fetch = vi.fn(async () => statusJson())
      input.inspectAccelerationActive = async () => true

      const report = await runDiagnostics(input)

      expect(report.items.find((item) => item.code === 'XINGMANG_NETWORK')).toMatchObject({
        state: 'pass',
        summary: '可连接星芒服务（开启加速时也直接连接，不经过加速线路）',
        details: { route: 'direct' },
      })
    })

    it('keeps the plain verdict when the acceleration state cannot be read', async () => {
      const input = dependencies(temporaryHome())
      input.fetch = vi.fn(async () => statusJson())
      input.inspectAccelerationActive = async () => { throw new Error('not ready') }

      const report = await runDiagnostics(input)

      const network = report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      expect(network).toMatchObject({ state: 'pass', summary: '可连接星芒服务' })
      expect(network?.details).not.toHaveProperty('route')
    })

    it('treats a login page served in place of the status endpoint as interception', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      const log = vi.fn()
      input.log = log
      input.fetch = vi.fn(async () => new Response('<html><body>请先登录校园网</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }))

      const report = await runDiagnostics(input)

      expect(report.items.find((item) => item.code === 'XINGMANG_NETWORK')).toMatchObject({
        state: 'fail',
        summary: networkFailureMessages.intercepted,
        details: { endpoint: 'https://xm.solov.cc/api/status', reason: 'intercepted', status: 200 },
      })
      expect(log).toHaveBeenCalledWith(
        'warn',
        'diagnostics.network.failed',
        expect.stringContaining('intercepted'),
        expect.objectContaining({ contentType: 'text/html; charset=utf-8' }),
      )
    })

    // 有的门户页不写 content-type，或者写成 JSON 骗过浏览器；判断看的是内容本身。
    it('judges by the body rather than the declared content type', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.fetch = vi.fn(async () => new Response('<html>portal</html>', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))

      const report = await runDiagnostics(input)

      expect(report.items.find((item) => item.code === 'XINGMANG_NETWORK')).toMatchObject({
        state: 'fail',
        details: { reason: 'intercepted' },
      })
    })

    it('does not read an error page body and still reports the HTTP status', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.fetch = vi.fn(async () => new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      }))

      const report = await runDiagnostics(input)

      const network = report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      expect(network).toMatchObject({ state: 'fail', details: { status: 502 } })
      expect(network?.summary).toContain('HTTP 502')
      expect(network?.details).not.toHaveProperty('reason')
    })

    it('classifies a connection cut while the answer is still arriving', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      const cut = new TypeError('terminated', {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      })
      input.fetch = vi.fn(async () => new Response(new ReadableStream({
        pull(controller) {
          controller.error(cut)
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))

      const report = await runDiagnostics(input)

      const network = report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      expect(network?.state).toBe('fail')
      expect(network?.details).toHaveProperty('reason')
    })

    it('probes the historical account site through its own public settings endpoint', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      const historical = relaySites.find((site) => site.accountBackend === 'sub2api')
      expect(historical).toBeDefined()
      input.relaySite = historical
      const fetchImpl = vi.fn(async (_url: string | URL | Request) => new Response(JSON.stringify({ code: 0, message: 'success', data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }))
      input.fetch = fetchImpl

      const report = await runDiagnostics(input)

      expect(fetchImpl.mock.calls[0][0]).toBe('https://api.solov.cc/api/v1/settings/public')
      const network = report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      expect(network).toMatchObject({ state: 'pass' })
      // 结论文案不出现站点名。
      expect(network?.summary).not.toMatch(/solov|星芒AI（/)
    })

    it('still falls back to the generic error for a failure that is not about the network', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      const log = vi.fn()
      input.fetch = vi.fn(async () => { throw new Error('当前运行时不支持 fetch') })
      input.log = log

      const report = await runDiagnostics(input)

      expect(report.items.find((item) => item.code === 'XINGMANG_NETWORK')).toMatchObject({
        state: 'error',
        summary: '检查时发生错误',
      })
      expect(log).not.toHaveBeenCalled()
    })

    // 直连适配第二步：选「自动」、这会儿走直连时，直连没查通就当场查默认线路，查通了算能连上，
    // 结论说清用的是哪条（方案第六节第 3 条原话）。
    describe('on the line the account site uses right now', () => {
      const directSite = createRelayEndpointRoutingSnapshot({ solov: 'direct' }).resolve('solov')
      const primarySite = createRelayEndpointRoutingSnapshot({ solov: 'primary' }).resolve('solov')

      function refused(): TypeError {
        return new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
      }

      function onRoute(route: Omit<DiagnosticsRelayRoute, 'primarySite' | 'reportLineFailure'>) {
        const input = dependencies(temporaryHome())
        const reportLineFailure = vi.fn<(reason: string) => void>()
        input.relaySite = route.line === 'direct' ? directSite : primarySite
        input.relayRoute = { ...route, primarySite, reportLineFailure }
        return { input, reportLineFailure }
      }

      function networkItem(report: Awaited<ReturnType<typeof runDiagnostics>>) {
        return report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      }

      // #941 第 2、7 节：「自动」最近一次换线路是什么时候、为什么，查得通查不通都写在这一项里。
      it('tells when and why auto last changed the line, keeping the code that started it for the report', async () => {
        const at = new Date(2026, 9, 7, 21, 14).getTime()
        const { input } = onRoute({
          line: 'primary', automatic: true, settled: true,
          lastChange: { from: 'direct', to: 'primary', reason: 'health-failed', trigger: 'ECONNRESET', at },
        })
        input.fetch = vi.fn(async () => statusJson())

        expect(networkItem(await runDiagnostics(input))).toMatchObject({
          state: 'pass',
          details: { lastRouteChange: '10月7日 21:14，线路2连续 3 次无法连接，已切换至线路1', lastRouteChangeTrigger: 'ECONNRESET' },
        })
      })

      it('also tells the last line change when neither line answers', async () => {
        const at = new Date(2026, 9, 7, 9, 5).getTime()
        const { input } = onRoute({
          line: 'direct', automatic: true, settled: true,
          lastChange: { from: 'primary', to: 'direct', reason: 'recovered', at },
        })
        input.fetch = vi.fn(async () => { throw refused() })

        const network = networkItem(await runDiagnostics(input))

        expect(network).toMatchObject({ state: 'fail', details: { lastRouteChange: '10月7日 09:05，线路2连续 10 分钟可正常连接，已切换回线路2' } })
        expect(network?.details).not.toHaveProperty('lastRouteChangeTrigger')
      })

      it('says nothing about line changes when auto has not changed the line yet', async () => {
        const { input } = onRoute({ line: 'direct', automatic: true, settled: true, lastChange: null })
        input.fetch = vi.fn(async () => statusJson())

        expect(networkItem(await runDiagnostics(input))?.details).not.toHaveProperty('lastRouteChange')
      })

      // xm 三线路 C16：工具线路那几行只进导出的报告；拿不到就当没有，不影响这一项的结论。
      it('adds the tool line report to the details and ignores a report that throws', async () => {
        const { input } = onRoute({ line: 'direct', automatic: true, settled: true })
        input.fetch = vi.fn(async () => statusJson())
        input.toolRoute = { site: requireRelaySite('solov'), report: () => ({ toolLine: '线路1', routeStatusFile: '还没读过' }) }

        expect(networkItem(await runDiagnostics(input))).toMatchObject({ state: 'pass', details: { toolLine: '线路1', routeStatusFile: '还没读过' } })

        input.toolRoute = { site: requireRelaySite('solov'), report: () => { throw new Error('boom') } }
        const network = networkItem(await runDiagnostics(input))
        expect(network).toMatchObject({ state: 'pass', summary: '可连接星芒服务，使用线路2' })
        expect(network?.details).not.toHaveProperty('toolLine')
      })

      it('says the check used direct when auto is on direct and direct answers', async () => {
        const { input, reportLineFailure } = onRoute({ line: 'direct', automatic: true, settled: true })
        const fetchImpl = vi.fn(async (_url: string | URL | Request) => statusJson())
        input.fetch = fetchImpl

        const network = networkItem(await runDiagnostics(input))

        expect(network).toMatchObject({
          state: 'pass',
          summary: '可连接星芒服务，使用线路2',
          details: { endpoint: 'https://xm-direct.solov.cc/api/status', line: 'direct' },
        })
        expect(network?.details).not.toHaveProperty('fellBack')
        expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual(['https://xm-direct.solov.cc/api/status'])
        expect(reportLineFailure).not.toHaveBeenCalled()
      })

      it('checks the default line when direct cannot be reached under auto and says it moved there', async () => {
        const { input, reportLineFailure } = onRoute({ line: 'direct', automatic: true, settled: true })
        const log = vi.fn()
        input.log = log
        const fetchImpl = vi.fn(async (url: string | URL | Request) => {
          if (String(url) === 'https://xm-direct.solov.cc/api/status') throw refused()
          return statusJson()
        })
        input.fetch = fetchImpl

        const network = networkItem(await runDiagnostics(input))

        expect(network).toMatchObject({
          state: 'pass',
          summary: '可连接星芒服务。线路2暂时无法连接，已自动切换至线路1',
          details: { endpoint: 'https://xm.solov.cc/api/status', line: 'primary', fellBack: true },
        })
        expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
          'https://xm-direct.solov.cc/api/status',
          'https://xm.solov.cc/api/status',
        ])
        expect(reportLineFailure).toHaveBeenCalledWith('ECONNREFUSED')
        expect(log).toHaveBeenCalledWith('info', 'diagnostics.network.fallback', expect.any(String), { reason: 'refused' })
      })

      it('checks the default line when the direct share of the time runs out, and asks the line to check itself', async () => {
        const { input, reportLineFailure } = onRoute({ line: 'direct', automatic: true, settled: true })
        const signals: Array<AbortSignal | null | undefined> = []
        input.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
          signals.push(init?.signal)
          if (String(url) === 'https://xm-direct.solov.cc/api/status') {
            throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
          }
          return statusJson()
        })

        const network = networkItem(await runDiagnostics(input))

        expect(network).toMatchObject({ state: 'pass', details: { line: 'primary', fellBack: true } })
        // 状态接口只回几百字节，几秒里一个字都没回来就是这会儿不通：叫线路那边查一轮（#941 第 3 节）。
        expect(reportLineFailure).toHaveBeenCalledWith('timeout')
        // 直连那一次另有一个更短的时限，默认线路用的是整项的时限。
        expect(signals).toHaveLength(2)
        expect(signals[0]).not.toBe(signals[1])
      })

      it('moves on from a gateway error page served on direct but not from an answer the service gave', async () => {
        const gateway = onRoute({ line: 'direct', automatic: true, settled: true })
        gateway.input.fetch = vi.fn(async (url: string | URL | Request) => String(url) === 'https://xm-direct.solov.cc/api/status'
          ? new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })
          : statusJson())

        expect(networkItem(await runDiagnostics(gateway.input))).toMatchObject({ state: 'pass', details: { line: 'primary', fellBack: true } })
        expect(gateway.reportLineFailure).toHaveBeenCalledWith('http-502')

        const service = onRoute({ line: 'direct', automatic: true, settled: true })
        const fetchImpl = vi.fn(async () => new Response('{"success":false,"message":"busy"}', {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }))
        service.input.fetch = fetchImpl

        const network = networkItem(await runDiagnostics(service.input))

        expect(network).toMatchObject({ state: 'fail', details: { endpoint: 'https://xm-direct.solov.cc/api/status', status: 503 } })
        expect(fetchImpl).toHaveBeenCalledTimes(1)
        expect(service.reportLineFailure).not.toHaveBeenCalled()
      })

      it('moves on when the proxy refuses the direct address or something other than the service answers on direct', async () => {
        const answers: Array<{ direct: () => Response; reported: string }> = [
          // 只放行老域名的公司网关：代理对直连域名的 CONNECT 回 403。
          { direct: () => { throw new TypeError('fetch failed', { cause: new Error('net::ERR_TUNNEL_CONNECTION_FAILED') }) }, reported: 'ERR_TUNNEL_CONNECTION_FAILED' },
          { direct: () => { throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') }) }, reported: 'intercepted' },
          { direct: () => new Response('<html>上网认证</html>', { status: 200, headers: { 'content-type': 'text/html' } }), reported: 'intercepted' },
          { direct: () => new Response('请先认证', { status: 200, headers: { 'content-type': 'text/plain' } }), reported: 'intercepted' },
          { direct: () => new Response('<html>Access denied</html>', { status: 403, headers: { 'content-type': 'text/html' } }), reported: 'intercepted' },
        ]
        for (const { direct, reported } of answers) {
          const { input, reportLineFailure } = onRoute({ line: 'direct', automatic: true, settled: true })
          input.fetch = vi.fn(async (url: string | URL | Request) => String(url) === 'https://xm-direct.solov.cc/api/status' ? direct() : statusJson())

          expect(networkItem(await runDiagnostics(input))).toMatchObject({ state: 'pass', details: { line: 'primary', fellBack: true } })
          expect(reportLineFailure).toHaveBeenCalledWith(reported)
        }
      })

      it('keeps the direct verdict when the default line does not answer either', async () => {
        const { input, reportLineFailure } = onRoute({ line: 'direct', automatic: true, settled: true })
        input.fetch = vi.fn(async () => { throw refused() })

        const network = networkItem(await runDiagnostics(input))

        expect(network).toMatchObject({
          state: 'fail',
          summary: networkFailureMessages.refused,
          details: { endpoint: 'https://xm-direct.solov.cc/api/status', reason: 'refused', siteId: 'solov' },
        })
        expect(reportLineFailure).toHaveBeenCalledTimes(1)
      })

      it('reports a connection timeout when direct served a gateway page and the default line never answers', async () => {
        const { input } = onRoute({ line: 'direct', automatic: true, settled: true })
        input.timeoutMs = 50
        input.fetch = vi.fn(async (url: string | URL | Request) => String(url) === 'https://xm-direct.solov.cc/api/status'
          ? new Response('<html>504</html>', { status: 504, headers: { 'content-type': 'text/html' } })
          : await new Promise<Response>(() => undefined))

        const network = networkItem(await runDiagnostics(input))

        expect(network).toMatchObject({
          state: 'fail',
          summary: networkFailureMessages.timeout,
          details: { endpoint: 'https://xm-direct.solov.cc/api/status', reason: 'timeout', siteId: 'solov' },
        })
      })

      it('leaves a line the customer pinned alone', async () => {
        const { input, reportLineFailure } = onRoute({ line: 'direct', automatic: false, settled: true })
        const fetchImpl = vi.fn(async () => { throw refused() })
        input.fetch = fetchImpl

        const network = networkItem(await runDiagnostics(input))

        expect(network).toMatchObject({ state: 'fail', details: { endpoint: 'https://xm-direct.solov.cc/api/status', reason: 'refused' } })
        expect(fetchImpl).toHaveBeenCalledTimes(1)
        expect(reportLineFailure).not.toHaveBeenCalled()
      })

      it('says auto already moved to the default line when it settled there earlier', async () => {
        const { input } = onRoute({ line: 'primary', automatic: true, settled: true })
        const fetchImpl = vi.fn(async (_url: string | URL | Request) => statusJson())
        input.fetch = fetchImpl
        input.inspectAccelerationActive = async () => true

        const network = networkItem(await runDiagnostics(input))

        expect(network).toMatchObject({
          state: 'pass',
          summary: '可连接星芒服务。线路2暂时无法连接，已自动切换至线路1（开启加速时也不经过加速线路）',
          details: { endpoint: 'https://xm.solov.cc/api/status', line: 'primary', route: 'direct' },
        })
        expect(network?.details).not.toHaveProperty('fellBack')
        expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual(['https://xm.solov.cc/api/status'])
      })

      // 已经退到默认线路、它也没查通：结论照它说，报给线路那边两条一起查（#1053）；答得上来就不报。
      it('reports the default line when auto already moved there and it fails too, without probing direct again', async () => {
        const failing = onRoute({ line: 'primary', automatic: true, settled: true })
        const failingFetch = vi.fn(async (_url: string | URL | Request) => { throw refused() })
        failing.input.fetch = failingFetch

        expect(networkItem(await runDiagnostics(failing.input))).toMatchObject({
          state: 'fail',
          details: { endpoint: 'https://xm.solov.cc/api/status', reason: 'refused' },
        })
        expect(failingFetch.mock.calls.map(([url]) => String(url))).toEqual(['https://xm.solov.cc/api/status'])
        expect(failing.reportLineFailure).toHaveBeenCalledWith('ECONNREFUSED')

        const answering = onRoute({ line: 'primary', automatic: true, settled: true })
        answering.input.fetch = vi.fn(async () => statusJson())
        expect(networkItem(await runDiagnostics(answering.input))).toMatchObject({ state: 'pass' })
        expect(answering.reportLineFailure).not.toHaveBeenCalled()
      })

      it('names the default line while auto has not settled yet and when the customer pinned it', async () => {
        for (const route of [{ automatic: true, settled: false }, { automatic: false, settled: true }]) {
          const { input } = onRoute({ line: 'primary', ...route })
          input.fetch = vi.fn(async () => statusJson())

          expect(networkItem(await runDiagnostics(input))).toMatchObject({
            state: 'pass',
            summary: '可连接星芒服务，使用线路1',
            details: { line: 'primary' },
          })
        }
      })

      it('words each verdict exactly as approved, with the acceleration note last', () => {
        expect(relayNetworkPassSummary(null, false)).toBe('可连接星芒服务')
        expect(relayNetworkPassSummary(null, true)).toBe('可连接星芒服务（开启加速时也直接连接，不经过加速线路）')
        // 星芒账号：xm 三线路附录 A。
        expect(relayNetworkPassSummary({ siteId: 'solov', line: 'direct', fellBack: false }, false)).toBe('可连接星芒服务，使用线路2')
        expect(relayNetworkPassSummary({ siteId: 'solov', line: 'primary', fellBack: false }, false)).toBe('可连接星芒服务，使用线路1')
        expect(relayNetworkPassSummary({ siteId: 'solov', line: 'primary', fellBack: true }, false)).toBe('可连接星芒服务。线路2暂时无法连接，已自动切换至线路1')
        expect(relayNetworkPassSummary({ siteId: 'solov', line: 'direct', fellBack: false }, true)).toBe('可连接星芒服务，使用线路2（开启加速时也不经过加速线路）')
        // 历史账号：用的是哪条照旧是直连适配方案第六节第 3 条；10-14 起先走默认线路、直连备用，退回那句跟着对调。
        expect(relayNetworkPassSummary({ siteId: 'solov-api', line: 'direct', fellBack: false }, false)).toBe('可连接星芒服务，使用线路2')
        expect(relayNetworkPassSummary({ siteId: 'solov-api', line: 'primary', fellBack: false }, false)).toBe('可连接星芒服务，使用线路1')
        expect(relayNetworkPassSummary({ siteId: 'solov-api', line: 'direct', fellBack: true }, false)).toBe('可连接星芒服务。线路1暂时无法连接，已自动切换至线路2')
        expect(relayNetworkPassSummary({ siteId: 'solov-api', line: 'direct', fellBack: false }, true)).toBe('可连接星芒服务，使用线路2（开启加速时也不经过加速线路）')
      })
    })

    // 历史账号先走默认线路（api 的 CF），直连备用（yoyo 10-14）：查法同上，两条对调。
    describe('on the historical account line', () => {
      const historicalPrimary = requireRelaySite('solov-api')
      const historicalDirect = requireRelaySite('solov-api', 'direct')

      function onHistoricalRoute(route: Pick<DiagnosticsRelayRoute, 'line' | 'automatic' | 'settled'>) {
        const input = dependencies(temporaryHome())
        const reportLineFailure = vi.fn<(reason: string) => void>()
        input.relaySite = route.line === 'direct' ? historicalDirect : historicalPrimary
        input.relayRoute = { ...route, primarySite: historicalPrimary, preferredLine: 'primary', backupSite: historicalDirect, reportLineFailure }
        return { input, reportLineFailure }
      }

      function networkItem(report: Awaited<ReturnType<typeof runDiagnostics>>) {
        return report.items.find((item) => item.code === 'XINGMANG_NETWORK')
      }

      function refused(): TypeError {
        return new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
      }

      it('checks direct when the default line cannot be reached under auto and says it moved there', async () => {
        const { input, reportLineFailure } = onHistoricalRoute({ line: 'primary', automatic: true, settled: true })
        const fetchImpl = vi.fn(async (url: string | URL | Request) => {
          if (String(url) === 'https://api.solov.cc/api/v1/settings/public') throw refused()
          return statusJson()
        })
        input.fetch = fetchImpl

        expect(networkItem(await runDiagnostics(input))).toMatchObject({
          state: 'pass',
          summary: '可连接星芒服务。线路1暂时无法连接，已自动切换至线路2',
          details: { endpoint: 'https://api-direct.solov.cc/api/v1/settings/public', line: 'direct', fellBack: true },
        })
        expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
          'https://api.solov.cc/api/v1/settings/public',
          'https://api-direct.solov.cc/api/v1/settings/public',
        ])
        expect(reportLineFailure).toHaveBeenCalledWith('ECONNREFUSED')
      })

      it('uses only the default line while it answers, and says auto already moved to direct when it settled there', async () => {
        const first = onHistoricalRoute({ line: 'primary', automatic: true, settled: true })
        const firstFetch = vi.fn(async (_url: string | URL | Request) => statusJson())
        first.input.fetch = firstFetch
        expect(networkItem(await runDiagnostics(first.input))).toMatchObject({ state: 'pass', summary: '可连接星芒服务，使用线路1', details: { line: 'primary' } })
        expect(firstFetch.mock.calls.map(([url]) => String(url))).toEqual(['https://api.solov.cc/api/v1/settings/public'])
        expect(first.reportLineFailure).not.toHaveBeenCalled()

        const moved = onHistoricalRoute({ line: 'direct', automatic: true, settled: true })
        const movedFetch = vi.fn(async (_url: string | URL | Request) => { throw refused() })
        moved.input.fetch = movedFetch
        // 已经在备用的直连上：直连没通不回头查默认线路，结论照直连说；但要报给线路那边，两条一起查一轮、
        // 默认线路通了当场切回去（#1053）。
        expect(networkItem(await runDiagnostics(moved.input))).toMatchObject({ state: 'fail', details: { endpoint: 'https://api-direct.solov.cc/api/v1/settings/public', reason: 'refused' } })
        expect(movedFetch).toHaveBeenCalledTimes(1)
        expect(moved.reportLineFailure).toHaveBeenCalledWith('ECONNREFUSED')
        moved.input.fetch = vi.fn(async () => statusJson())
        const network = networkItem(await runDiagnostics(moved.input))
        expect(network).toMatchObject({ state: 'pass', summary: '可连接星芒服务。线路1暂时无法连接，已自动切换至线路2', details: { line: 'direct' } })
        expect(network?.details).not.toHaveProperty('fellBack')
      })

      it('names direct when the customer pinned it', async () => {
        const { input } = onHistoricalRoute({ line: 'direct', automatic: false, settled: true })
        input.fetch = vi.fn(async () => statusJson())
        expect(networkItem(await runDiagnostics(input))).toMatchObject({ state: 'pass', summary: '可连接星芒服务，使用线路2', details: { line: 'direct' } })
      })
    })
  })

  describe('describeRelayRouteChange', () => {
    it('says when the line changed, in local time, and why, without any address', () => {
      const at = new Date(2026, 0, 3, 8, 0).getTime()
      expect(describeRelayRouteChange({ from: 'primary', to: 'direct', reason: 'startup', at })).toBe('1月3日 08:00，检测到线路2可以连接，使用线路2')
      expect(describeRelayRouteChange({ from: 'direct', to: 'primary', reason: 'health-failed', trigger: 'ETIMEDOUT', at }))
        .toBe('1月3日 08:00，线路2连续 3 次无法连接，已切换至线路1')
      expect(describeRelayRouteChange({ from: 'primary', to: 'direct', reason: 'recovered', at })).toBe('1月3日 08:00，线路2连续 10 分钟可正常连接，已切换回线路2')
    })

    // 0.2.19 起历史账号先走线路1（CF）、线路2 备用（yoyo 10-14）：按记下的 from、to 说，新旧两种记录都对。
    it('describes the historical account moving off and back to line 1, which it now uses first', () => {
      const at = new Date(2026, 0, 3, 8, 0).getTime()
      expect(describeRelayRouteChange({ from: 'primary', to: 'primary', reason: 'startup', at })).toBe('1月3日 08:00，检测到线路1可以连接，使用线路1')
      expect(describeRelayRouteChange({ from: 'primary', to: 'direct', reason: 'health-failed', trigger: 'scheduled', at }))
        .toBe('1月3日 08:00，线路1连续 3 次无法连接，已切换至线路2')
      expect(describeRelayRouteChange({ from: 'direct', to: 'primary', reason: 'recovered', at })).toBe('1月3日 08:00，线路1连续 10 分钟可正常连接，已切换回线路1')
    })

    // 全新安装开机那一轮只查一次就改了，不能说成「连着 3 次」（#963）。
    it('says a first-launch change came from one check', () => {
      const at = new Date(2026, 0, 3, 8, 0).getTime()
      expect(describeRelayRouteChange({ from: 'direct', to: 'primary', reason: 'health-failed', trigger: 'first-launch', at }))
        .toBe('1月3日 08:00，首次启动时检测到线路2无法连接，已切换至线路1')
    })

    // 先走的那条健康检查查得通、上面的请求却接连没走通才换的，也不能说成「连着 3 次没连上」（#1157 第 1 条）。
    it('says a change came from requests that kept failing on the line', () => {
      const at = new Date(2026, 0, 3, 8, 0).getTime()
      expect(describeRelayRouteChange({ from: 'direct', to: 'primary', reason: 'health-failed', trigger: 'request-failures', at }))
        .toBe('1月3日 08:00，线路2上的请求连续中途中断、未收到响应，已切换至线路1')
    })

    // 两条一起查的那一轮（开机、唤醒、换网、重新检测）当场换的，也不能说成「连着 3 次」（#1053）。
    it('says a change from a check of both lines happened on the spot, in either direction', () => {
      const at = new Date(2026, 0, 3, 8, 0).getTime()
      expect(describeRelayRouteChange({ from: 'direct', to: 'primary', reason: 'line-down', trigger: 'network', at }))
        .toBe('1月3日 08:00，检测到线路2无法连接、线路1可以连接，已立即切换至线路1')
      expect(describeRelayRouteChange({ from: 'primary', to: 'direct', reason: 'line-down', trigger: 'startup', at }))
        .toBe('1月3日 08:00，检测到线路1无法连接、线路2可以连接，已立即切换至线路2')
    })
  })

  describe('relayStatusProbeUrl', () => {
    it('points every site at a JSON endpoint on the origin its CLIs call, never at the home page', () => {
      for (const site of relaySites) {
        const url = new URL(relayStatusProbeUrl(site))
        expect(url.origin).toBe(new URL(site.providerBaseUrls.claude).origin)
        expect(url.protocol).toBe('https:')
        expect(url.pathname.startsWith('/api/')).toBe(true)
      }
      expect(relayStatusProbeUrl(relaySites[0])).toBe('https://xm.solov.cc/api/status')
    })

    it('refuses to probe a site that is not served over https', () => {
      const site = { ...relaySites[0], providerBaseUrls: { ...relaySites[0].providerBaseUrls, claude: 'http://xm.solov.cc' } }
      expect(() => relayStatusProbeUrl(site)).toThrow('https')
    })
  })

  describe('relaySiteStatusProbeUrls', () => {
    const onDirect = { solov: { line: 'direct', settled: true }, 'solov-api': { line: 'primary', settled: true } } as const

    it('lists where to probe each entrance of the site an address belongs to, the one in use first', () => {
      expect(relaySiteStatusProbeUrls('https://xm.solov.cc/api/status', onDirect))
        .toEqual(['https://xm-direct.solov.cc/api/status', 'https://xm.solov.cc/api/status'])
      expect(relaySiteStatusProbeUrls('https://xm-direct.solov.cc/v1/chat/completions', onDirect))
        .toEqual(['https://xm-direct.solov.cc/api/status', 'https://xm.solov.cc/api/status'])
      expect(relaySiteStatusProbeUrls('https://api-direct.solov.cc/api/v1/settings/public', onDirect))
        .toEqual(['https://api.solov.cc/api/v1/settings/public', 'https://api-direct.solov.cc/api/v1/settings/public'])
    })

    it('knows nothing of addresses that are not an entrance of a site, the retired IP entry included', () => {
      expect(relaySiteStatusProbeUrls('https://github.com/anthropics', onDirect)).toEqual([])
      expect(relaySiteStatusProbeUrls('https://38.147.105.28:8443/api/status', onDirect)).toEqual([])
      expect(relaySiteStatusProbeUrls('not a url', onDirect)).toEqual([])
    })
  })

  // 候选 4：证书过没过期是拿本机时钟比出来的，所以「证书日期对不上」的真正源头
  // 往往是这台电脑的时间。这一次探测的响应头里就有服务器时间，顺手比一次。
  describe('clock skew from a response header', () => {
    it('reads the server time out of the Date header', () => {
      const now = new Date('2026-09-22T08:10:00.000Z')
      expect(clockSkewMs('Tue, 22 Sep 2026 08:00:00 GMT', now)).toBe(10 * 60 * 1000)
      expect(clockSkewMs('Tue, 22 Sep 2026 08:20:00 GMT', now)).toBe(-10 * 60 * 1000)
    })

    it('answers null rather than guessing when there is nothing to compare against', () => {
      const now = new Date('2026-09-22T08:10:00.000Z')
      expect(clockSkewMs(null, now)).toBeNull()
      expect(clockSkewMs(undefined, now)).toBeNull()
      expect(clockSkewMs('', now)).toBeNull()
      expect(clockSkewMs('不是一个时间', now)).toBeNull()
    })

    it('names a real settings page on each supported system', () => {
      expect(clockSyncGuidance('win32')).toContain('时间和语言')
      expect(clockSyncGuidance('darwin')).toContain('日期与时间')
      expect(clockSyncGuidance('linux')).toContain('自动同步')
    })

    // D56（时间数字格式.md N-6）：差一天以前写「约 1442 分钟」，看不出是一天还是一年，也看不出快了还是慢了。
    it.each([
      ['twenty minutes fast', 20 * 60_000, '快约 20 分钟'],
      ['forty-nine minutes slow', -49 * 60_000, '慢约 49 分钟'],
      ['an hour and a half fast', 90 * 60_000, '快约 2 小时'],
      ['three and a half hours slow', -3.5 * 3_600_000, '慢约 4 小时'],
      ['a day and two minutes fast', 1_442 * 60_000, '快约 24 小时'],
      ['two days slow', -2 * 86_400_000, '慢约 2 天'],
      ['a year fast', 525_600 * 60_000, '快约 365 天'],
    ])('says a clock that is %s in the unit that fits', (_label, skewMs, amount) => {
      expect(clockSkewSummary(skewMs, 'win32')).toBe(
        `可连接星芒服务，但本机系统时间比实际时间${amount}，可能导致登录、安装、更新时证书校验不通过。${clockSyncGuidance('win32')}`,
      )
    })

    it.each([
      ['eight hours fast', 8 * 3_600_000 + 90_000, '快约 8 小时'],
      ['sixteen hours slow', -(16 * 3_600_000 - 2 * 60_000), '慢约 16 小时'],
      ['an hour slow', -(3_600_000 + 4 * 60_000), '慢约 1 小时'],
      ['just under an hour fast', 59 * 60_000 + 40_000, '快约 1 小时'],
    ])('points a whole number of hours (%s) at the time zone', (_label, skewMs, amount) => {
      expect(clockSkewSummary(skewMs, 'darwin')).toBe(
        `可连接星芒服务，但本机系统时间比实际时间${amount}，可能是时区设置有误，可能导致登录、安装、更新时证书校验不通过。${clockSyncGuidance('darwin')}`,
      )
    })

    it('does not blame the time zone for a whole day', () => {
      expect(clockSkewSummary(24 * 3_600_000, 'win32')).not.toContain('时区设错')
      expect(clockSkewSummary(3 * 86_400_000, 'win32')).not.toContain('时区设错')
      // 离整小时差出五分钟以上就不是时区，是钟走错了。
      expect(clockSkewSummary(8 * 3_600_000 + 6 * 60_000, 'win32')).not.toContain('时区设错')
    })
  })

  describe('system clock comparison on the network probe', () => {
    function probe(input: DiagnosticsDependencies, headers: Record<string, string>) {
      const fetchImpl = vi.fn(async () => statusJson(headers))
      input.fetch = fetchImpl
      return fetchImpl
    }

    function networkItem(report: Awaited<ReturnType<typeof runDiagnostics>>) {
      return report.items.find((item) => item.code === 'XINGMANG_NETWORK')
    }

    it('stays quiet while the clock is within five minutes of the server', async () => {
      const input = dependencies(temporaryHome())
      const fetchImpl = probe(input, { date: 'Tue, 22 Sep 2026 08:00:00 GMT' })
      input.now = () => new Date('2026-09-22T08:04:30.000Z')

      const report = await runDiagnostics(input)

      expect(networkItem(report)).toMatchObject({ state: 'pass', summary: '可连接星芒服务' })
      // 不新增请求：这一项本来就要发的那一次请求就是全部。
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['ahead of the server', '2026-09-22T08:20:00.000Z', 20],
      ['behind the server', '2026-09-22T07:11:00.000Z', -49],
    ])('marks a clock %s as something to look at', async (_label, localTime, minutes) => {
      const input = dependencies(temporaryHome())
      const fetchImpl = probe(input, { date: 'Tue, 22 Sep 2026 08:00:00 GMT' })
      input.now = () => new Date(localTime)

      const report = await runDiagnostics(input)

      const network = networkItem(report)
      expect(network).toMatchObject({
        state: 'warn',
        details: { status: 200, clockSkewMinutes: minutes },
      })
      expect(network?.summary).toContain(`${minutes > 0 ? '快' : '慢'}约 ${Math.abs(minutes)} 分钟，可能导致登录`)
      expect(network?.summary).toContain('自动设置时间')
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    it('names the entry point of whichever system the user is on', async () => {
      const input = dependencies(temporaryHome())
      probe(input, { date: 'Tue, 22 Sep 2026 08:00:00 GMT' })
      input.platform = 'darwin'
      input.now = () => new Date('2026-09-22T09:00:00.000Z')

      const report = await runDiagnostics(input)

      expect(networkItem(report)?.summary).toContain('系统设置 → 通用 → 日期与时间')
    })

    it.each([
      ['no Date header at all', {}],
      ['a Date header nothing can parse', { date: 'not-a-date' }],
    ])('says nothing about the clock when the answer carries %s', async (_label, headers) => {
      const input = dependencies(temporaryHome())
      probe(input, headers)
      input.now = () => new Date('2031-01-01T00:00:00.000Z')

      const report = await runDiagnostics(input)

      const network = networkItem(report)
      expect(network).toMatchObject({ state: 'pass', summary: '可连接星芒服务' })
      expect(network?.details).not.toHaveProperty('clockSkewMinutes')
    })
  })

  describe('PROVIDER_ENVIRONMENT_OVERRIDE', () => {
    function overrideItem(report: Awaited<ReturnType<typeof runDiagnostics>>) {
      return report.items.find((item) => item.code === 'PROVIDER_ENVIRONMENT_OVERRIDE')
    }

    // Gemini CLI 下线（2026-10-14）前这一项也看它的这五个。
    const retiredGeminiVariables = ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_GEMINI_API_KEY', 'GEMINI_MODEL', 'GOOGLE_GENAI_API_VERSION']

    it('passes when nothing in the environment can override the account configuration', async () => {
      const home = temporaryHome()

      const report = await runDiagnostics(dependencies(home))

      expect(overrideItem(report)).toMatchObject({
        state: 'pass',
        summary: '未另行设置工具地址或密钥',
        details: { count: 0 },
      })
    })

    it('offers the one-click clear only on Windows and only while something clearable remains', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = { ANTHROPIC_API_KEY: 'sk-must-not-leak' }
      expect(overrideItem(await runDiagnostics({ ...input, platform: 'win32' }))?.details?.fix).toBe('clear-user-overrides')
      expect(overrideItem(await runDiagnostics({ ...input, platform: 'darwin' }))?.details?.fix).toBeUndefined()
      input.env = { CLAUDE_CONFIG_DIR: path.join(home, 'elsewhere') }
      const folderOnly = overrideItem(await runDiagnostics({ ...input, platform: 'win32' }))
      expect(folderOnly?.state).not.toBe('pass')
      expect(folderOnly?.details?.fix).toBeUndefined()
    })

    it('names the variables it found without ever reading their values', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = {
        ANTHROPIC_BASE_URL: 'https://gateway.example.com',
        ANTHROPIC_AUTH_TOKEN: 'sk-must-not-leak-token',
        OPENAI_BASE_URL: 'https://gateway.example.com/v1',
        openai_api_key: 'sk-must-not-leak-key',
      }

      const report = await runDiagnostics(input)
      const item = overrideItem(report)

      // 这四个都盖不过写入的配置，是「正常」；名字只进导出报告，检查页不上屏（yoyo 11-06「体检改」）。
      expect(item).toEqual({
        code: 'PROVIDER_ENVIRONMENT_OVERRIDE',
        title: '电脑中另行设置的工具地址或密钥',
        state: 'pass',
        summary: '电脑中另行设置的工具地址或密钥不会覆盖当前账号的设置，不影响使用',
        // 大小写不敏感：Windows 上 `openai_api_key` 与大写是同一个变量。
        details: { reportOnlyVariables: 'ANTHROPIC_BASE_URL（Claude Code）、ANTHROPIC_AUTH_TOKEN（Claude Code）、OPENAI_BASE_URL（Codex CLI）、OPENAI_API_KEY（Codex CLI）' },
        durationMs: expect.any(Number),
      })
      expect(JSON.stringify(item)).not.toMatch(/must-not-leak|gateway\.example\.com/)
    })

    it('names a variable that takes a CLI off the account on screen, and every other one it found alongside', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = {
        ANTHROPIC_BASE_URL: 'https://gateway.example.com',
        ANTHROPIC_AUTH_TOKEN: 'sk-must-not-leak-token',
        OPENAI_BASE_URL: 'https://gateway.example.com/v1',
        ANTHROPIC_API_KEY: 'sk-must-not-leak-key',
      }

      const item = overrideItem(await runDiagnostics(input))

      expect(item?.state).toBe('fail')
      expect(item?.details).toMatchObject({
        count: 4,
        variable1: 'ANTHROPIC_BASE_URL（Claude Code）',
        variable2: 'ANTHROPIC_AUTH_TOKEN（Claude Code）',
        variable3: 'ANTHROPIC_API_KEY（Claude Code，将绕开当前账号）',
        variable4: 'OPENAI_BASE_URL（Codex CLI）',
      })
      expect(item?.details).not.toHaveProperty('reportOnlyVariables')
      expect(JSON.stringify(item)).not.toMatch(/must-not-leak|gateway\.example\.com/)
    })

    // 这两个在沙箱里实测会让 CLI 绕开写入的配置（diagnostics-override-checks.ts 的 breaksAccount），
    // 用户在终端里跑就连不上当前账号，所以是待处理，开机提示也会数它。
    it.each([
      ['ANTHROPIC_API_KEY', 'sk-must-not-leak', 'Claude Code'],
      ['CLAUDE_CONFIG_DIR', '/must-not-leak/claude', 'Claude Code'],
    ])('treats %s as a finding to handle because it takes the CLI off the current account', async (name, value, tool) => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = { [name]: value }

      const item = overrideItem(await runDiagnostics(input))

      expect(item).toMatchObject({
        state: 'fail',
        summary: `电脑中另行设置了 ${name}，将导致 ${tool} 不使用当前账号的设置。请删除这些设置后重新打开工具；如不清楚如何删除，请在「反馈与客服」页导出报告并发送给客服`,
        details: { count: 1, variable1: `${name}（${tool}，将绕开当前账号）` },
      })
      expect(JSON.stringify(item)).not.toContain('must-not-leak')
    })

    // #1157 第 11 条：这几个开关一打开，Claude Code 改走云厂商；设成 0、false 的等于没设。
    it('treats a switch that sends Claude Code to a cloud provider as a finding, but not one that is off', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = { CLAUDE_CODE_USE_BEDROCK: '1' }

      expect(overrideItem(await runDiagnostics(input))).toMatchObject({
        state: 'fail',
        summary: '电脑中另行设置了 CLAUDE_CODE_USE_BEDROCK，将导致 Claude Code 不使用当前账号的设置。请删除这些设置后重新打开工具；如不清楚如何删除，请在「反馈与客服」页导出报告并发送给客服',
        details: { count: 1, variable1: 'CLAUDE_CODE_USE_BEDROCK（Claude Code，将绕开当前账号）' },
      })

      input.env = { CLAUDE_CODE_USE_BEDROCK: '0', CLAUDE_CODE_USE_VERTEX: 'false', CLAUDE_CODE_USE_FOUNDRY: '' }
      expect(overrideItem(await runDiagnostics(input))).toMatchObject({
        state: 'pass',
        summary: '未另行设置工具地址或密钥',
        details: { count: 0 },
      })
    })

    // 设它的人多半自己在终端里用 Bedrock、Vertex；从星芒打开时已经不带了，删不删得他自己定。
    it('does not offer to clear a cloud provider switch on Windows', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.platform = 'win32'
      input.env = { CLAUDE_CODE_USE_VERTEX: 'true' }

      const item = overrideItem(await runDiagnostics(input))

      expect(item?.state).toBe('fail')
      expect(item?.details?.fix).toBeUndefined()
      expect(clearableEnvironmentOverrides(input.env, [], home)).toEqual([])
    })

    // Mac 上这些多半写在 ~/.zshrc 里，检查页看不见，靠启动脚本在用星芒账号时去掉（已知45）。
    // 以后哪个变量实测改成会绕开当前账号，那边的名单得一起加上。
    it('leaves every variable that takes a CLI off the current account to the macOS launcher to drop', async () => {
      const home = temporaryHome()
      const dropped = new Set(providerIds.flatMap((provider) => macosShellOverrideVariables(provider, 'relay')))
      const breaking: string[] = []
      for (const name of environmentOverrideNames) {
        const input = dependencies(home)
        input.env = { [name]: 'https://must-not-leak.example.com/elsewhere' }
        if (overrideItem(await runDiagnostics(input))?.state === 'fail') breaking.push(name)
      }

      expect(breaking.length).toBeGreaterThan(0)
      expect(breaking.filter((name) => !dropped.has(name))).toEqual([])
    })

    // #1081：Windows、Linux 上从星芒打开时也不带这些，和 Mac 一样，只在用星芒账号时。
    it('leaves every variable that takes a CLI off the current account out of what every platform hands it on the Xingmang account', async () => {
      const home = temporaryHome()
      const dropped = new Set(providerIds.flatMap((provider) => launchExcludedEnvironmentVariables(provider, 'relay')))
      const breaking: string[] = []
      for (const name of environmentOverrideNames) {
        const input = dependencies(home)
        input.env = { [name]: 'https://must-not-leak.example.com/elsewhere' }
        if (overrideItem(await runDiagnostics(input))?.state === 'fail') breaking.push(name)
      }

      expect(breaking.length).toBeGreaterThan(0)
      expect(breaking.filter((name) => !dropped.has(name))).toEqual([])
    })

    describe('on macOS', () => {
      // 这几项要真建文件再经 readSafeUtf8File 读；Windows 上建链接要另给权限，而这一半本来就只在 Mac 上跑。
      const posixHost = process.platform !== 'win32'

      function macosInput(home: string, modes: Partial<Record<ProviderId, ProviderAccountMode>> = {}) {
        const input = dependencies(home)
        input.platform = 'darwin'
        // 要读文件，给足时间，免得机器忙时这一项报「检查超时」。
        input.timeoutMs = 2000
        input.inspectProvider = (provider) => {
          const mode = modes[provider] ?? 'relay'
          return {
            ...inspection(provider, home, 'sk-super-secret-value'),
            ...(mode === 'relay' ? {} : { matchesRelay: false, hasApiKey: mode === 'unknown', apiKey: mode === 'unknown' ? 'sk-elsewhere' : '' }),
          }
        }
        return input
      }

      function realHome(): string {
        // macOS 的临时目录在 /var 下，而 /var 是指向 /private/var 的链接，readSafeUtf8File 不读穿过链接的路径。
        return fs.realpathSync.native(temporaryHome())
      }

      function writeShellSettings(home: string, file: string, text: string): void {
        const target = path.join(home, ...file.split('/'))
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, text)
      }

      it.runIf(posixHost)('names a key the shell settings export, with the file but never the value', async () => {
        const home = realHome()
        writeShellSettings(home, '.zshrc', '# 别家中转的教程\nexport ANTHROPIC_API_KEY=sk-must-not-leak\n')

        const item = overrideItem(await runDiagnostics(macosInput(home)))

        expect(item).toMatchObject({
          state: 'warn',
          summary: '终端设置中另行设置了 ANTHROPIC_API_KEY：从星芒打开的工具不受影响，自行在终端中直接使用 Claude Code 时将不使用当前账号的设置。如无需使用，请将这几项从终端设置中删除',
          details: { count: 1, variable1: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.zshrc）' },
        })
        expect(item?.details?.fix).toBeUndefined()
        expect(JSON.stringify(item)).not.toContain('must-not-leak')
      })

      it.runIf(posixHost)('lists every file a variable sits in and names each variable once', async () => {
        const home = realHome()
        writeShellSettings(home, '.zshrc', 'export ANTHROPIC_API_KEY=sk-must-not-leak CLAUDE_CONFIG_DIR=/must-not-leak/claude\n')
        writeShellSettings(home, '.zprofile', 'ANTHROPIC_API_KEY=sk-must-not-leak\nexport ANTHROPIC_API_KEY\n')
        writeShellSettings(home, '.config/fish/config.fish', 'set -gx CLAUDE_CONFIG_DIR /must-not-leak/claude\n')

        const item = overrideItem(await runDiagnostics(macosInput(home)))

        expect(item).toMatchObject({
          state: 'warn',
          summary: '终端设置中另行设置了 ANTHROPIC_API_KEY、CLAUDE_CONFIG_DIR：从星芒打开的工具不受影响，自行在终端中直接使用 Claude Code 时将不使用当前账号的设置。如无需使用，请将这几项从终端设置中删除',
          details: {
            count: 4,
            variable1: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.zshrc）',
            variable2: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.zprofile）',
            variable3: 'CLAUDE_CONFIG_DIR（Claude Code，在 ~/.zshrc）',
            variable4: 'CLAUDE_CONFIG_DIR（Claude Code，在 ~/.config/fish/config.fish）',
          },
        })
        expect(JSON.stringify(item)).not.toContain('must-not-leak')
      })

      it.runIf(posixHost)('reads every startup file a login shell may run', async () => {
        const home = realHome()
        const files = ['.zshrc', '.zprofile', '.zshenv', '.zlogin', '.bash_profile', '.bash_login', '.profile', '.bashrc']
        for (const file of files) writeShellSettings(home, file, 'export ANTHROPIC_API_KEY=sk-shell\n')
        writeShellSettings(home, '.config/fish/config.fish', 'set -gx ANTHROPIC_API_KEY sk-shell\n')

        const details = overrideItem(await runDiagnostics(macosInput(home)))?.details

        expect(details).toMatchObject({ count: 9 })
        expect(Object.entries(details ?? {}).filter(([key]) => key.startsWith('variable')).map(([, label]) => label)).toEqual([
          ...files.map((file) => `ANTHROPIC_API_KEY（Claude Code，在 ~/${file}）`),
          'ANTHROPIC_API_KEY（Claude Code，在 ~/.config/fish/config.fish）',
        ])
      })

      // 下线的 Gemini CLI 的变量写在终端设置里也不再找。
      it.runIf(posixHost)('only looks for the variables that take a tool off the account', async () => {
        const home = realHome()
        writeShellSettings(home, '.zshrc', [...environmentOverrideNames, ...retiredGeminiVariables]
          .map((name) => `export ${name}=https://must-not-leak.example.com/elsewhere`)
          .join('\n'))

        const details = overrideItem(await runDiagnostics(macosInput(home)))?.details

        expect(details).toMatchObject({ count: 7 })
        expect(Object.entries(details ?? {}).filter(([key]) => key.startsWith('variable')).map(([, label]) => label)).toEqual([
          'ANTHROPIC_API_KEY（Claude Code，在 ~/.zshrc）',
          'CLAUDE_CONFIG_DIR（Claude Code，在 ~/.zshrc）',
          ...claudePlatformSwitches.map((name) => `${name}（Claude Code，在 ~/.zshrc）`),
        ])
      })

      it.runIf(posixHost)('names a cloud provider switch the shell settings turn on, and skips one turned off', async () => {
        const home = realHome()
        writeShellSettings(home, '.zshrc', 'export CLAUDE_CODE_USE_BEDROCK=1\nexport CLAUDE_CODE_USE_VERTEX=0\n')

        expect(overrideItem(await runDiagnostics(macosInput(home)))).toMatchObject({
          state: 'warn',
          details: { count: 1, variable1: 'CLAUDE_CODE_USE_BEDROCK（Claude Code，在 ~/.zshrc）' },
        })
      })

      // SH-12：fish 的 conf.d 里每个文件、set -Ux 存进 fish_variables 的也读；没 --export 的只在 fish 里，不算。
      it.runIf(posixHost)('also reads fish conf.d files and exported universal variables', async () => {
        const home = realHome()
        writeShellSettings(home, '.config/fish/conf.d/relay.fish', 'set -gx ANTHROPIC_API_KEY sk-must-not-leak\n')
        writeShellSettings(home, '.config/fish/conf.d/notes.txt', 'set -gx ANTHROPIC_API_KEY sk-must-not-leak\n')
        writeShellSettings(home, '.config/fish/fish_variables', [
          '# This file contains fish universal variable definitions.',
          '# VERSION: 3.0',
          'SETUVAR --export CLAUDE_CONFIG_DIR:\\x2fmust\\x2dnot\\x2dleak',
          'SETUVAR ANTHROPIC_API_KEY:sk\\x2dnot\\x2dexported',
          '',
        ].join('\n'))

        const item = overrideItem(await runDiagnostics(macosInput(home)))

        expect(item).toMatchObject({
          state: 'warn',
          details: {
            count: 2,
            variable1: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.config/fish/conf.d/relay.fish）',
            variable2: 'CLAUDE_CONFIG_DIR（Claude Code，在 ~/.config/fish/fish_variables）',
          },
        })
        expect(JSON.stringify(item)).not.toContain('must-not-leak')
      })

      it.runIf(posixHost)('leaves a tool that is not on the 星芒 account alone', async () => {
        const home = realHome()
        writeShellSettings(home, '.zshrc', 'export ANTHROPIC_API_KEY=sk-own CLAUDE_CONFIG_DIR=/own\n')

        for (const mode of ['official', 'unknown'] as const) {
          expect(overrideItem(await runDiagnostics(macosInput(home, { claude: mode }))), mode).toMatchObject({
            state: 'pass',
            details: { count: 0 },
          })
        }
        expect(overrideItem(await runDiagnostics(macosInput(home)))).toMatchObject({
          state: 'warn',
          details: {
            count: 2,
            variable1: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.zshrc）',
            variable2: 'CLAUDE_CONFIG_DIR（Claude Code，在 ~/.zshrc）',
          },
        })
      })

      it.runIf(posixHost)('skips a value that points at the default Claude folder or nothing, and a key that is never exported', async () => {
        const home = realHome()
        writeShellSettings(home, '.zshrc', [
          'export CLAUDE_CONFIG_DIR=~/.claude',
          'export CLAUDE_CONFIG_DIR="$HOME/.claude/"',
          'export CLAUDE_CONFIG_DIR=',
          '# export ANTHROPIC_API_KEY=sk-commented',
          'ANTHROPIC_API_KEY=sk-not-exported',
        ].join('\n'))

        expect(overrideItem(await runDiagnostics(macosInput(home)))).toMatchObject({
          state: 'pass',
          summary: '未另行设置工具地址或密钥',
          details: { count: 0 },
        })
      })

      it.runIf(posixHost)('reports a value it cannot work out, and one export that points away is enough', async () => {
        const home = realHome()
        writeShellSettings(home, '.zshrc', [
          'export CLAUDE_CONFIG_DIR=~/.claude',
          'use_other_relay() { export CLAUDE_CONFIG_DIR=$XDG_CONFIG_HOME/claude; }',
        ].join('\n'))

        expect(overrideItem(await runDiagnostics(macosInput(home)))).toMatchObject({
          state: 'warn',
          details: { count: 1, variable1: 'CLAUDE_CONFIG_DIR（Claude Code，在 ~/.zshrc）' },
        })
      })

      it.runIf(posixHost)('does not follow a linked shell settings file and notes why only in the log', async () => {
        const home = realHome()
        writeShellSettings(home, 'dotfiles/zshrc', 'export ANTHROPIC_API_KEY=sk-must-not-leak\n')
        fs.symlinkSync(path.join(home, 'dotfiles', 'zshrc'), path.join(home, '.zshrc'))
        const log = vi.fn()

        const item = overrideItem(await runDiagnostics({ ...macosInput(home), log }))

        expect(item).toMatchObject({ state: 'pass', details: { count: 0 } })
        expect(log).toHaveBeenCalledWith('info', 'diagnostics.shell-settings.skipped', '终端设置文件没读', expect.objectContaining({ file: '~/.zshrc' }))
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/must-not-leak/)
        expect(JSON.stringify(log.mock.calls)).not.toContain(home)
      })

      it.runIf(posixHost)('keeps one line per variable when the app environment and a shell file carry the same one', async () => {
        const home = realHome()
        writeShellSettings(home, '.zshrc', 'export ANTHROPIC_API_KEY=sk-shell\n')
        const input = macosInput(home)
        input.env = { ANTHROPIC_API_KEY: 'sk-shell', CLAUDE_CONFIG_DIR: '/elsewhere/claude' }

        expect(overrideItem(await runDiagnostics(input))).toMatchObject({
          state: 'warn',
          details: {
            count: 2,
            variable1: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.zshrc）',
            variable2: 'CLAUDE_CONFIG_DIR（Claude Code，将绕开当前账号）',
          },
        })
      })

      // 星芒自己是从终端打开的、环境里就带着这几个时，从星芒打开的工具也已经不受影响（已知45 ③）。
      it('says the same when the app itself was started with those variables', async () => {
        const home = temporaryHome()
        const input = macosInput(home)
        input.env = { ANTHROPIC_API_KEY: 'sk-must-not-leak', CLAUDE_CONFIG_DIR: '/must-not-leak/claude' }

        const item = overrideItem(await runDiagnostics(input))

        expect(item).toMatchObject({
          state: 'warn',
          summary: '终端设置中另行设置了 ANTHROPIC_API_KEY、CLAUDE_CONFIG_DIR：从星芒打开的工具不受影响，自行在终端中直接使用 Claude Code 时将不使用当前账号的设置。如无需使用，请将这几项从终端设置中删除',
          details: {
            count: 2,
            variable1: 'ANTHROPIC_API_KEY（Claude Code，将绕开当前账号）',
            variable2: 'CLAUDE_CONFIG_DIR（Claude Code，将绕开当前账号）',
          },
        })
        expect(JSON.stringify(item)).not.toContain('must-not-leak')
      })

      it('keeps a variable the launcher still passes on a finding to handle, and names only the ones that break the account', async () => {
        const home = temporaryHome()
        const input = macosInput(home, { claude: 'official' })
        input.env = { ANTHROPIC_API_KEY: 'sk-own', OPENAI_BASE_URL: 'https://gateway.example.com/v1' }

        expect(overrideItem(await runDiagnostics(input))).toMatchObject({
          state: 'fail',
          summary: '电脑中另行设置了 ANTHROPIC_API_KEY，将导致 Claude Code 不使用当前账号的设置。请删除这些设置后重新打开工具；如不清楚如何删除，请在「反馈与客服」页导出报告并发送给客服',
          details: {
            count: 2,
            variable1: 'ANTHROPIC_API_KEY（Claude Code，将绕开当前账号）',
            variable2: 'OPENAI_BASE_URL（Codex CLI）',
          },
        })
      })

      it('calls a variable that takes a tool off the account a finding to handle exactly when the launcher passes it on', async () => {
        const home = temporaryHome()
        const checked: string[] = []
        for (const name of environmentOverrideNames) {
          const windows = dependencies(home)
          windows.env = { [name]: 'https://must-not-leak.example.com/elsewhere' }
          if (overrideItem(await runDiagnostics(windows))?.state !== 'fail') continue
          for (const mode of ['relay', 'official', 'unknown'] as const) {
            const input = macosInput(home, Object.fromEntries(providerIds.map((provider) => [provider, mode])))
            input.env = { [name]: 'https://must-not-leak.example.com/elsewhere' }
            const dropped = providerIds.some((provider) => macosShellOverrideVariables(provider, mode).includes(name))
            expect(overrideItem(await runDiagnostics(input))?.state, `${name} ${mode}`).toBe(dropped ? 'warn' : 'fail')
            checked.push(`${name} ${mode}`)
          }
        }
        // ANTHROPIC_API_KEY、CLAUDE_CONFIG_DIR 和改走云厂商的五个开关，各三种账号。
        expect(checked).toHaveLength(21)
      })
    })

    // SH-5：Windows 的 Git Bash、PowerShell 启动文件，Linux 的 ~/.bashrc 这些，客户自己开命令窗口时会读，星芒开的窗口不读。
    describe('on Windows and Linux', () => {
      const posixHost = process.platform !== 'win32'

      function platformInput(home: string, platform: 'win32' | 'linux', env: NodeJS.ProcessEnv = {}) {
        const input = dependencies(home)
        input.platform = platform
        input.env = env
        input.timeoutMs = 2000
        input.inspectProvider = (provider) => inspection(provider, home, 'sk-super-secret-value')
        return input
      }

      function realHome(): string {
        return fs.realpathSync.native(temporaryHome())
      }

      function writeSettings(home: string, file: string, content: string | Buffer): void {
        const target = path.join(home, ...file.split('/'))
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, content)
      }

      it('decodes profiles saved as UTF-16 or with a UTF-8 byte order mark', () => {
        const text = "$env:ANTHROPIC_API_KEY = 'sk-中'"
        const bigEndian = Buffer.from(text, 'utf16le').swap16()
        expect(decodeShellSettingsBytes(Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]))).toBe(text)
        expect(decodeShellSettingsBytes(Buffer.concat([Buffer.from([0xFE, 0xFF]), bigEndian]))).toBe(text)
        expect(decodeShellSettingsBytes(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text)]))).toBe(text)
        expect(decodeShellSettingsBytes(Buffer.from(text))).toBe(text)
      })

      const shellOnlySummary = '终端设置中另行设置了 ANTHROPIC_API_KEY：从星芒打开的工具不受影响，自行在终端中直接使用 Claude Code 时将不使用当前账号的设置。如无需使用，请将这几项从终端设置中删除'

      it.runIf(posixHost)('names a key in the Linux ~/.bashrc, with the file but never the value', async () => {
        const home = realHome()
        writeSettings(home, '.bashrc', '# 别家中转的教程\nexport ANTHROPIC_API_KEY=sk-must-not-leak\n')

        const item = overrideItem(await runDiagnostics(platformInput(home, 'linux')))

        expect(item).toMatchObject({
          state: 'warn',
          summary: shellOnlySummary,
          details: { count: 1, variable1: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.bashrc）' },
        })
        expect(JSON.stringify(item)).not.toContain('must-not-leak')
      })

      it.runIf(posixHost)('reads the Git Bash files and both PowerShell profile folders on Windows, in the real Documents folder', async () => {
        const home = realHome()
        const documents = path.join(home, 'OneDrive', 'Documents')
        writeSettings(home, '.bash_profile', 'export ANTHROPIC_API_KEY=sk-must-not-leak\r\n')
        writeSettings(home, 'OneDrive/Documents/PowerShell/Microsoft.PowerShell_profile.ps1', '$env:ANTHROPIC_API_KEY = "sk-must-not-leak"\r\n')
        // Windows PowerShell 5.1 的 `>` 存成带 BOM 的 UTF-16。
        writeSettings(home, 'OneDrive/Documents/WindowsPowerShell/profile.ps1', Buffer.concat([
          Buffer.from([0xFF, 0xFE]),
          Buffer.from("[Environment]::SetEnvironmentVariable('CLAUDE_CONFIG_DIR', 'D:\\must-not-leak', 'User')\r\n", 'utf16le'),
        ]))
        // 星芒不认的地方：zsh 的文件 Git Bash 不读，个人文件夹下没挪走的 Documents 也不是这台电脑的「文档」。
        writeSettings(home, '.zshrc', 'export CLAUDE_CODE_USE_BEDROCK=1\n')
        writeSettings(home, 'Documents/PowerShell/profile.ps1', '$env:CLAUDE_CODE_USE_VERTEX = 1\n')

        const input = platformInput(home, 'win32')
        input.documentsDirectory = documents
        const item = overrideItem(await runDiagnostics(input))

        expect(item).toMatchObject({
          state: 'warn',
          details: {
            count: 3,
            variable1: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.bash_profile）',
            variable2: 'ANTHROPIC_API_KEY（Claude Code，在 ~/OneDrive/Documents/PowerShell/Microsoft.PowerShell_profile.ps1）',
            variable3: 'CLAUDE_CONFIG_DIR（Claude Code，在 ~/OneDrive/Documents/WindowsPowerShell/profile.ps1）',
          },
        })
        // 按钮删的是进程环境里的变量，删不到文件里，不挂。
        expect(item?.details?.fix).toBeUndefined()
        expect(JSON.stringify(item)).not.toContain('must-not-leak')
      })

      it('reads redirected PowerShell profiles without running or reporting storage write checks', async () => {
        const home = realHome()
        writeSettings(home, 'Redirected/PowerShell/profile.ps1', '$env:ANTHROPIC_API_KEY = "sk-must-not-leak"\r\n')
        const inspectDocuments = vi.fn(() => ({ state: 'writable' as const }))
        const report = await runDiagnostics({
          ...platformInput(home, 'win32'),
          shellDocumentsDirectory: path.join(home, 'Redirected'),
          inspectDocuments,
        })

        expect(overrideItem(report)).toMatchObject({ state: 'warn', summary: shellOnlySummary })
        expect(inspectDocuments).not.toHaveBeenCalled()
        expect(report.items.some((item) => item.code === 'DOCUMENTS_WRITABLE' || item.code === 'AI_OUTPUT')).toBe(false)
      })

      it.runIf(posixHost)('falls back to Documents under the home folder when the host gives no Documents folder', async () => {
        const home = realHome()
        writeSettings(home, 'Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1', '$env:ANTHROPIC_API_KEY = $env:SOME_KEY\n')

        expect(overrideItem(await runDiagnostics(platformInput(home, 'win32')))).toMatchObject({
          state: 'warn',
          summary: shellOnlySummary,
          details: { variable1: 'ANTHROPIC_API_KEY（Claude Code，在 ~/Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1）' },
        })
      })

      it.runIf(posixHost)('keeps the environment finding, its fail state and the clear button next to a file finding', async () => {
        const home = realHome()
        writeSettings(home, '.bashrc', 'export ANTHROPIC_API_KEY=sk-must-not-leak\n')

        const item = overrideItem(await runDiagnostics(platformInput(home, 'win32', { ANTHROPIC_API_KEY: 'sk-must-not-leak' })))

        expect(item).toMatchObject({
          state: 'fail',
          details: {
            count: 2,
            variable1: 'ANTHROPIC_API_KEY（Claude Code，将绕开当前账号）',
            variable2: 'ANTHROPIC_API_KEY（Claude Code，在 ~/.bashrc）',
            fix: 'clear-user-overrides',
          },
        })
        expect(item?.summary).toContain('电脑中另行设置了 ANTHROPIC_API_KEY，将导致 Claude Code 不使用当前账号的设置')
      })

      it.runIf(posixHost)('leaves a file alone that only sets a value pointing back at the current account', async () => {
        const home = realHome()
        writeSettings(home, '.bashrc', `export CLAUDE_CONFIG_DIR="$HOME/.claude"\nexport ANTHROPIC_API_KEY=\n`)

        expect(overrideItem(await runDiagnostics(platformInput(home, 'linux')))).toMatchObject({
          state: 'pass',
          details: { count: 0 },
        })
      })
    })

    // 这些实测盖不过写入的配置（2026-11-06 用 Codex 0.164～0.167、Claude Code 2.1.310 重测过）：算正常，
    // 不挂在「需要处理」里，Windows 上也不给一键删除——它可能是客户给别的程序用的。
    it.each([
      ['ANTHROPIC_BASE_URL', 'https://gateway.example.com', 'Claude Code'],
      ['ANTHROPIC_AUTH_TOKEN', 'sk-shell', 'Claude Code'],
      ['OPENAI_BASE_URL', 'https://gateway.example.com/v1', 'Codex CLI'],
      ['OPENAI_API_KEY', 'sk-shell', 'Codex CLI'],
    ])('passes %s because the written configuration still wins', async (name, value, tool) => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = { [name]: value }

      for (const platform of ['win32', 'darwin', 'linux'] as const) {
        const item = overrideItem(await runDiagnostics({ ...input, platform }))
        expect(item, platform).toMatchObject({
          state: 'pass',
          summary: '电脑中另行设置的工具地址或密钥不会覆盖当前账号的设置，不影响使用',
          details: { reportOnlyVariables: `${name}（${tool}）` },
        })
        expect(item?.details?.fix, platform).toBeUndefined()
      }
    })

    // Gemini CLI 下线（2026-10-14）：星芒不再管它的账号，它的变量不报、不给一键删除。
    it('no longer reports or offers to clear the variables of the retired Gemini CLI', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = Object.fromEntries(retiredGeminiVariables.map((name) => [name, 'https://must-not-leak.example.com/elsewhere']))

      for (const platform of ['win32', 'darwin', 'linux'] as const) {
        const item = overrideItem(await runDiagnostics({ ...input, platform }))
        expect(item, platform).toMatchObject({
          state: 'pass',
          summary: '未另行设置工具地址或密钥',
          details: { count: 0 },
        })
        expect(item?.details?.fix, platform).toBeUndefined()
      }
      expect(environmentOverrideNames.filter((name) => retiredGeminiVariables.includes(name))).toEqual([])
    })

    // 直连适配第二步：「自动」走直连时，照旧教程指着默认线路的地址不能被当成别家报「待处理」、给一键删除。
    describe('on the line the account site uses right now', () => {
      const directSite = createRelayEndpointRoutingSnapshot({ solov: 'direct' }).resolve('solov')
      const primarySite = createRelayEndpointRoutingSnapshot({ solov: 'primary' }).resolve('solov')

      function onRoute(line: 'direct' | 'primary', automatic: boolean, env: NodeJS.ProcessEnv) {
        const input = dependencies(temporaryHome())
        input.relaySite = line === 'direct' ? directSite : primarySite
        input.relayRoute = { line, automatic, settled: true, primarySite, reportLineFailure: vi.fn() }
        input.env = env
        input.platform = 'win32'
        return input
      }

      it('counts the default line and the direct line as the current account while auto runs on direct', async () => {
        for (const url of ['https://xm.solov.cc', 'https://xm-direct.solov.cc']) {
          const item = overrideItem(await runDiagnostics(onRoute('direct', true, { ANTHROPIC_BASE_URL: url, OPENAI_BASE_URL: `${url}/v1` })))

          expect(item).toMatchObject({
            state: 'pass',
            summary: '电脑中另行设置的工具地址同样指向当前账号，不影响使用',
            details: { reportOnlyVariables: 'ANTHROPIC_BASE_URL（Claude Code，已指向当前账号）、OPENAI_BASE_URL（Codex CLI，已指向当前账号）' },
          })
          expect(item?.details?.fix).toBeUndefined()
        }
      })

      it('adds the default line to the line in use only under auto', () => {
        const route = { primarySite, automatic: true }

        expect(environmentAccountBaseUrls(directSite, route)).toEqual([directSite.providerBaseUrls, primarySite.providerBaseUrls])
        expect(environmentAccountBaseUrls(directSite, { ...route, automatic: false })).toEqual([directSite.providerBaseUrls])
        expect(environmentAccountBaseUrls(directSite, undefined)).toEqual([directSite.providerBaseUrls])
      })

      // 剩下的地址变量都盖不过写入的配置（breaksAccount 为 false）：不指向当前账号也算正常，只是说法不同，
      // 也不给一键删除。
      it('no longer calls an address on direct the current account once auto has moved to the default line', async () => {
        const item = overrideItem(await runDiagnostics(onRoute('primary', true, { ANTHROPIC_BASE_URL: 'https://xm-direct.solov.cc' })))

        expect(item).toMatchObject({
          state: 'pass',
          summary: '电脑中另行设置的工具地址或密钥不会覆盖当前账号的设置，不影响使用',
          details: { reportOnlyVariables: 'ANTHROPIC_BASE_URL（Claude Code）' },
        })
        expect(item?.details?.fix).toBeUndefined()
      })

      it('no longer calls the default line the current account for someone who fixed the direct line', async () => {
        const fixed = overrideItem(await runDiagnostics(onRoute('direct', false, { ANTHROPIC_BASE_URL: 'https://xm.solov.cc' })))
        const direct = overrideItem(await runDiagnostics(onRoute('direct', false, { ANTHROPIC_BASE_URL: 'https://xm-direct.solov.cc' })))

        expect(fixed).toMatchObject({ state: 'pass', details: { reportOnlyVariables: 'ANTHROPIC_BASE_URL（Claude Code）' } })
        expect(direct).toMatchObject({ state: 'pass', details: { reportOnlyVariables: 'ANTHROPIC_BASE_URL（Claude Code，已指向当前账号）' } })
      })
    })

    it('ignores a CLAUDE_CONFIG_DIR that points at the default directory', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = { CLAUDE_CONFIG_DIR: path.join(home, '.claude') }

      expect(overrideItem(await runDiagnostics(input))).toMatchObject({ state: 'pass', details: { count: 0 } })
    })

    it('names only the variables that break the account when both kinds are set', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = { ANTHROPIC_BASE_URL: 'https://gateway.example.com', OPENAI_API_KEY: 'sk-shell', ANTHROPIC_API_KEY: 'sk-shell' }

      expect(overrideItem(await runDiagnostics(input))).toMatchObject({
        state: 'fail',
        summary: '电脑中另行设置了 ANTHROPIC_API_KEY，将导致 Claude Code 不使用当前账号的设置。请删除这些设置后重新打开工具；如不清楚如何删除，请在「反馈与客服」页导出报告并发送给客服',
        details: {
          count: 3,
          variable1: 'ANTHROPIC_BASE_URL（Claude Code）',
          variable2: 'ANTHROPIC_API_KEY（Claude Code，将绕开当前账号）',
          variable3: 'OPENAI_API_KEY（Codex CLI）',
        },
      })
    })

    it('does not scold a base URL that already points at the current account', async () => {
      const home = temporaryHome()
      const input = dependencies(home)
      input.env = { ANTHROPIC_BASE_URL: 'https://xm.solov.cc/', OPENAI_BASE_URL: 'https://xm.solov.cc/v1' }

      const report = await runDiagnostics(input)

      expect(overrideItem(report)).toMatchObject({
        state: 'pass',
        summary: '电脑中另行设置的工具地址同样指向当前账号，不影响使用',
        details: { reportOnlyVariables: 'ANTHROPIC_BASE_URL（Claude Code，已指向当前账号）、OPENAI_BASE_URL（Codex CLI，已指向当前账号）' },
      })
    })

    it('ignores the CODEX_HOME this app injects itself and reports one pointed elsewhere', async () => {
      const home = temporaryHome()
      const managed = dependencies(home)
      managed.env = { CODEX_HOME: path.join(home, '.codex') }

      expect(overrideItem(await runDiagnostics(managed))).toMatchObject({
        state: 'pass',
        details: { count: 0 },
      })

      const redirected = dependencies(home)
      redirected.env = { CODEX_HOME: path.join(home, 'elsewhere') }
      redirected.providerRoots = { userHome: home, codexHome: path.join(home, 'elsewhere') }

      // 星芒的配置就写在它指的地方（codex-home.ts），盖不过当前账号。
      expect(overrideItem(await runDiagnostics(redirected))).toMatchObject({
        state: 'pass',
        summary: '电脑中另行设置的工具地址或密钥不会覆盖当前账号的设置，不影响使用',
        details: { reportOnlyVariables: 'CODEX_HOME（Codex CLI）' },
      })
    })

    function ignoredCodexHomeInput(home: string, value: string, reason: 'relative' | 'nul' = 'relative') {
      const input = dependencies(home)
      // The host has already replaced CODEX_HOME with the default it resolved.
      input.env = { CODEX_HOME: path.join(home, '.codex') }
      input.providerRoots = { userHome: home, codexHome: path.join(home, '.codex') }
      input.ignoredCodexHome = { value, reason }
      return input
    }

    it('flags an ignored CODEX_HOME as blocking when Codex outside the app would miss the account', async () => {
      const home = temporaryHome()
      const input = ignoredCodexHomeInput(home, '%USERPROFILE%/must-not-leak-user/.codex')

      const item = overrideItem(await runDiagnostics(input))

      expect(item).toMatchObject({
        state: 'fail',
        summary: '电脑中有一项 Codex 设置有误，软件已忽略该设置，但在软件外打开 Codex 将无法连接当前账号',
        details: { count: 1, variable1: 'CODEX_HOME（Codex CLI，设置有误，已忽略）' },
      })
      expect(JSON.stringify(item)).not.toMatch(/must-not-leak|USERPROFILE/)
    })

    it('treats an unexpanded home shortcut and a NUL value as unreachable', async () => {
      const home = temporaryHome()

      expect(overrideItem(await runDiagnostics(ignoredCodexHomeInput(home, '~/.codex')))?.state).toBe('fail')
      expect(overrideItem(await runDiagnostics(ignoredCodexHomeInput(home, `${home}\0x`, 'nul')))?.state).toBe('fail')
    })

    it('only warns when the relative value still resolves to the managed Codex directory from the user home', async () => {
      const home = temporaryHome()

      expect(overrideItem(await runDiagnostics(ignoredCodexHomeInput(home, '.codex')))).toMatchObject({
        state: 'warn',
        summary: '电脑中有一项 Codex 设置有误，软件已忽略该设置',
      })
    })

    it('only warns when Codex is not connected to the current account anyway', async () => {
      const home = temporaryHome()
      const input = ignoredCodexHomeInput(home, '~/.codex')
      input.inspectProvider = (provider) => ({
        ...inspection(provider, home, 'sk-super-secret-value'),
        ...(provider === 'codex' ? { exists: false, hasApiKey: false, matchesRelay: false, apiKey: '' } : {}),
      })

      expect(overrideItem(await runDiagnostics(input))?.state).toBe('warn')
    })

    it('mentions a variable that takes a CLI off the account after the ignored CODEX_HOME', async () => {
      const home = temporaryHome()
      const input = ignoredCodexHomeInput(home, '.codex')
      input.env = { ...input.env, ANTHROPIC_API_KEY: 'sk-must-not-leak' }

      const item = overrideItem(await runDiagnostics(input))

      expect(item).toMatchObject({
        state: 'fail',
        summary: '电脑中有一项 Codex 设置有误，软件已忽略该设置；电脑中另行设置了 ANTHROPIC_API_KEY，将导致 Claude Code 不使用当前账号的设置。请删除这些设置后重新打开工具；如不清楚如何删除，请在「反馈与客服」页导出报告并发送给客服',
        details: {
          count: 2,
          variable1: 'CODEX_HOME（Codex CLI，设置有误，已忽略）',
          variable2: 'ANTHROPIC_API_KEY（Claude Code，将绕开当前账号）',
        },
      })
      expect(JSON.stringify(item)).not.toContain('must-not-leak')
    })

    it('keeps the variables that cannot override the account off screen after the ignored CODEX_HOME', async () => {
      const home = temporaryHome()
      const input = ignoredCodexHomeInput(home, '.codex')
      input.env = { ...input.env, OPENAI_API_KEY: 'sk-must-not-leak' }

      const item = overrideItem(await runDiagnostics(input))

      expect(item).toMatchObject({
        state: 'warn',
        summary: '电脑中有一项 Codex 设置有误，软件已忽略该设置',
        details: {
          count: 1,
          variable1: 'CODEX_HOME（Codex CLI，设置有误，已忽略）',
          reportOnlyVariables: 'OPENAI_API_KEY（Codex CLI）',
        },
      })
      expect(item?.details).not.toHaveProperty('variable2')
      expect(JSON.stringify(item)).not.toContain('must-not-leak')
    })
  })

  it('contains a timed out item while the other checks still complete', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.timeoutMs = 20
    input.inspectTool = async (tool) => {
      if (tool === 'node') return await new Promise(() => undefined)
      return { installed: true, version: '1.0.0', path: path.join(home, 'bin', tool) }
    }

    const report = await runDiagnostics(input)
    const node = report.items.find((item) => item.code === 'RUNTIME_NODE')
    const npm = report.items.find((item) => item.code === 'RUNTIME_NPM')
    expect(node).toMatchObject({ state: 'error', summary: '检查超时' })
    expect(npm).toMatchObject({ state: 'pass' })
    expect(report.durationMs).toBeLessThan(500)
  })

  // 已知7：只用 Codex 桌面端的客户，首页运行环境卡说 Node.js「可选 · 未装」，检查页却是两行红色。
  it('lowers a missing Node.js and npm to a reminder when no command-line tool is installed', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    const installed = new Set<DiagnosticToolId>(['python', 'git'])
    input.inspectTool = async (tool) => installed.has(tool)
      ? { installed: true, version: `${tool} 1.0.0`, path: path.join(home, 'bin', `${tool}.exe`) }
      : { installed: false, version: null, path: null }

    const report = await runDiagnostics(input)

    for (const code of ['RUNTIME_NODE', 'RUNTIME_NPM']) {
      expect(report.items.find((item) => item.code === code)).toMatchObject({ state: 'warn', summary: '未安装', details: { installed: false } })
    }
    expect(report.counts.warn).toBe(report.items.filter((item) => item.state === 'warn').length)
    expect(report.counts.fail).toBe(report.items.filter((item) => item.state === 'fail').length)
  })

  it('keeps a missing Node.js and npm as failures while a command-line tool is installed', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    const installed = new Set<DiagnosticToolId>(['python', 'git', 'codex'])
    input.inspectTool = async (tool) => installed.has(tool)
      ? { installed: true, version: `${tool} 1.0.0`, path: path.join(home, 'bin', `${tool}.exe`) }
      : { installed: false, version: null, path: null }

    const report = await runDiagnostics(input)

    for (const code of ['RUNTIME_NODE', 'RUNTIME_NPM']) {
      expect(report.items.find((item) => item.code === code)).toMatchObject({ state: 'fail', details: { installed: false } })
    }
  })

  describe('reconcileNodeRuntimeWithClis', () => {
    function item(code: string, state: DiagnosticItem['state'], details?: DiagnosticItem['details']): DiagnosticItem {
      return { code, title: code, state, summary: state === 'error' ? '检查超时' : '未安装', details, durationMs: 1 }
    }
    const missingClis = ['CLI_CLAUDE', 'CLI_CODEX', 'CLI_GROK'].map((code) => item(code, 'warn', { installed: false }))

    // 查不出来装没装，就不能说用不到（同首页：没检测出来的工具算在用）。
    it('keeps Node.js red when a command-line tool could not be detected', () => {
      const items = [...missingClis.slice(1), item('CLI_CLAUDE', 'error', { reason: '单项检查超过 8000ms' }), item('RUNTIME_NODE', 'fail', { installed: false })]

      expect(reconcileNodeRuntimeWithClis(items).find((entry) => entry.code === 'RUNTIME_NODE')?.state).toBe('fail')
    })

    it('leaves a timed out Node.js check and the other runtimes alone', () => {
      const items = [...missingClis, item('RUNTIME_NODE', 'error', { reason: '单项检查超过 8000ms' }), item('RUNTIME_PYTHON', 'warn', { installed: false }), item('RUNTIME_GIT', 'warn', { installed: false })]

      expect(reconcileNodeRuntimeWithClis(items)).toEqual(items)
    })
  })

  it('turns a slow permission check into a reminder instead of a red timeout', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.timeoutMs = 20
    input.platform = 'win32'
    input.inspectElevationCapability = async () => await new Promise(() => undefined)

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'ADMINISTRATOR')

    expect(item).toMatchObject({ state: 'warn', title: '运行权限', details: { timedOut: true } })
    expect(item?.summary).toContain('不影响软件使用')
    expect(item?.summary).not.toContain('超时')
  })

  it('treats a missing Git as optional (warn) and spells out the impact', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    const previous = input.inspectTool!
    input.inspectTool = async (tool, signal) =>
      tool === 'git' ? { installed: false, version: null, path: null } : previous(tool, signal)

    const report = await runDiagnostics(input)

    const git = report.items.find((item) => item.code === 'RUNTIME_GIT')
    expect(git).toMatchObject({ state: 'warn', details: { required: false, installed: false } })
    // Windows 依赖是这份夹具的平台；提示要说清楚缺了会怎样，而不只是「未安装」。
    expect(git?.summary).toContain('Claude Code')
    expect(git?.summary).toContain('安装 Git')
  })

  it('explains the macOS git/python3 shims instead of a bare "not installed"', async () => {
    const home = temporaryHome()
    const input = { ...dependencies(home), platform: 'darwin' as const }
    const previous = input.inspectTool!
    input.inspectTool = async (tool, signal) =>
      tool === 'git' || tool === 'python'
        ? { installed: false, version: null, path: null, commandLineToolsShim: true }
        : previous(tool, signal)

    const report = await runDiagnostics(input)

    const git = report.items.find((item) => item.code === 'RUNTIME_GIT')
    const python = report.items.find((item) => item.code === 'RUNTIME_PYTHON')
    expect(git).toMatchObject({ state: 'warn', details: { installed: false } })
    expect(git?.summary).toContain('macOS 自带的 git 需先安装苹果的「命令行开发者工具」才能使用')
    expect(git?.summary).toContain('「安装 Git」')
    expect(git?.summary).not.toContain('终端')
    // PowerShell 那句只在 Windows 成立。
    expect(git?.summary).not.toContain('PowerShell')
    expect(python).toMatchObject({ state: 'warn' })
    expect(python?.summary).toContain('macOS 自带的 python3 需先安装「命令行开发者工具」才能使用')
  })

  it('explains a pending Xcode license on the Git and Python rows without leaking the raw message', async () => {
    const home = temporaryHome()
    const input = { ...dependencies(home), platform: 'darwin' as const }
    const previous = input.inspectTool!
    input.inspectTool = async (tool, signal) =>
      tool === 'git' || tool === 'python'
        ? { installed: false, version: null, path: null, commandLineToolsShim: true, xcodeLicensePending: true }
        : previous(tool, signal)

    const report = await runDiagnostics(input)

    const git = report.items.find((item) => item.code === 'RUNTIME_GIT')
    const python = report.items.find((item) => item.code === 'RUNTIME_PYTHON')
    expect(git).toMatchObject({ state: 'warn', details: { installed: false } })
    expect(git?.summary).toContain('Xcode 安装后尚未点击「同意」')
    expect(git?.summary).not.toContain('空壳')
    expect(python).toMatchObject({ state: 'warn' })
    expect(python?.summary).toContain('Xcode 安装后尚未点击「同意」')
    for (const summary of [git?.summary, python?.summary]) {
      expect(summary).not.toMatch(/sudo|xcodebuild|xcode-select/)
    }
  })

  it('passes the Git check when Git is present', async () => {
    const home = temporaryHome()
    const report = await runDiagnostics(dependencies(home))

    expect(report.items.find((item) => item.code === 'RUNTIME_GIT')).toMatchObject({
      state: 'pass',
      details: { required: false, installed: true },
    })
  })

  it('reports a missing system PowerShell as a launch-blocking failure', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.inspectPowerShell = async () => ({ installed: false, version: null, path: null })

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'SYSTEM_POWERSHELL')).toMatchObject({
      state: 'fail',
      summary: expect.stringContaining('未找到打开工具所需的系统命令窗口'),
      details: { installed: false, path: null },
    })
  })

  it('warns instead of requiring administrator privileges', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.inspectAdministrator = async () => true

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'ADMINISTRATOR')).toMatchObject({
      state: 'warn',
      title: '运行权限',
      summary: '当前以管理员权限运行，建议普通启动',
      details: { elevated: true, required: false },
    })
  })

  // #1321: typing another administrator's password at the prompt ends in 2225, so the
  // line must not suggest it; it points at installing from an administrator account.
  it('tells a standard Windows account to install Node.js from an administrator account', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.inspectElevationCapability = async () => 'standard'

    const report = await runDiagnostics(input)
    const item = report.items.find((entry) => entry.code === 'ADMINISTRATOR')

    expect(item).toMatchObject({
      state: 'warn',
      summary: '当前以普通用户权限运行。该 Windows 账号不在管理员组，无法完成安装 Node.js、Codex 桌面端时所需的管理员授权。Node.js 可先使用管理员账号登录 Windows 完成安装，安装后本机所有 Windows 账号均可使用；公司或学校的电脑请联系 IT 协助，也可请 IT 预先安装 Node.js LTS 版',
      details: { elevated: false, canElevate: false },
    })
    expect(item?.summary).not.toContain('密码')
  })

  it('stays a plain pass when the account can elevate, and when the probe cannot answer', async () => {
    const home = temporaryHome()
    for (const [capability, canElevate] of [['administrator', true], ['unknown', null]] as const) {
      const input = dependencies(home)
      input.inspectElevationCapability = async () => capability

      const report = await runDiagnostics(input)

      expect(report.items.find((item) => item.code === 'ADMINISTRATOR')).toMatchObject({
        state: 'pass',
        summary: '当前以普通用户权限运行',
        details: { elevated: false, canElevate },
      })
    }
  })

  it('does not ask the elevation question on macOS, where this app never elevates', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.platform = 'darwin'
    input.inspectElevationCapability = async () => {
      throw new Error('must not probe on macOS')
    }

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'ADMINISTRATOR')).toMatchObject({
      state: 'pass',
      summary: '当前以普通用户权限运行',
    })
  })

  it('explains that an elevated start with a failed startup probe was treated as administrator', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.windowsExecution = {
      mode: 'trusted-only',
      elapsedMs: 15_020,
      probeFailure: { reason: 'blocked', detail: 'Add-Type : Cannot add type. Compilation errors occurred.' },
    }
    input.inspectAdministrator = async () => true
    // The failure answer must not depend on a second probe of the same kind.
    input.inspectElevationCapability = async () => {
      throw new Error('must not probe capability once the startup probe failed')
    }

    const report = await runDiagnostics(input)
    const item = report.items.find((entry) => entry.code === 'ADMINISTRATOR')

    expect(item).toMatchObject({
      state: 'warn',
      details: { elevated: true, executionMode: 'trusted-only', probeFailure: 'blocked', probeElapsedMs: 15_020 },
    })
    expect(item?.summary).toContain('已按管理员方式处理')
    expect(item?.summary).toContain('被安全软件或电脑的管控策略拦截')
    expect(item?.summary).toContain('直接双击重新打开')
    // 上游英文原文只进运行日志，不上屏；文案不出现技术词。
    expect(item?.summary).not.toMatch(/Add-Type|Compilation|PowerShell|管理员组|SID/)
    // 不能教用户「以管理员身份运行」来绕过去。
    expect(item?.summary).not.toContain('以管理员身份运行本')
  })

  it('reports a plain user when the startup probe learned nothing and was treated as an ordinary user', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.windowsExecution = {
      mode: 'same-user',
      elapsedMs: 15_000,
      probeFailure: { reason: 'timeout', detail: 'signal=SIGTERM' },
    }
    input.inspectAdministrator = async () => {
      throw new Error('powershell timed out again')
    }
    input.inspectElevationCapability = async () => {
      throw new Error('must not probe capability once the startup probe failed')
    }

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'ADMINISTRATOR')

    expect(item).toMatchObject({
      state: 'pass',
      summary: '当前以普通用户权限运行',
      details: { elevated: null, executionMode: 'same-user', probeFailure: 'timeout', probeElapsedMs: 15_000 },
    })
  })

  it('still advises a normal start when the live token is elevated after an unanswered startup probe', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.windowsExecution = { mode: 'same-user', elapsedMs: 900, probeFailure: { reason: 'failed', detail: 'x' } }
    input.inspectAdministrator = async () => true

    expect((await runDiagnostics(input)).items.find((item) => item.code === 'ADMINISTRATOR')).toMatchObject({
      state: 'warn',
      summary: '当前以管理员权限运行，建议普通启动',
      details: { probeFailure: 'failed', executionMode: 'same-user' },
    })
  })

  it('calmly passes an account whose ordinary token is already elevated', async () => {
    // The built-in Administrator (or a machine with the consent prompt turned off)
    // runs every program at High integrity with a default token, so the startup
    // probe settled on same-user and there is no "normal start" to ask for. Codex
    // Desktop opens on such an account too (full-trust package), so the row no
    // longer warns about store apps either.
    const home = temporaryHome()
    const input = dependencies(home)
    input.windowsExecution = { mode: 'same-user', elapsedMs: 120 }
    input.inspectAdministrator = async () => true
    input.inspectElevationCapability = async () => {
      throw new Error('must not probe capability for an elevated token')
    }

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'ADMINISTRATOR')

    expect(item).toMatchObject({
      state: 'pass',
      details: { elevated: true, required: false, alwaysElevated: true },
    })
    expect(item?.summary).toContain('无需处理')
    expect(item?.summary).not.toMatch(/普通启动|双击|UAC|用户账户控制|提权|Administrator|商店|Codex/)
  })

  it('still advises a normal start when the app was explicitly elevated', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.windowsExecution = { mode: 'trusted-only', elapsedMs: 120 }
    input.inspectAdministrator = async () => true

    expect((await runDiagnostics(input)).items.find((item) => item.code === 'ADMINISTRATOR')).toMatchObject({
      state: 'warn',
      summary: '当前以管理员权限运行，建议普通启动',
    })
  })

  it('keeps the old answers when the startup probe succeeded or on macOS', async () => {
    const home = temporaryHome()
    const succeeded = dependencies(home)
    succeeded.windowsExecution = { mode: 'same-user', elapsedMs: 900 }
    expect((await runDiagnostics(succeeded)).items.find((item) => item.code === 'ADMINISTRATOR')).toMatchObject({
      state: 'pass',
      summary: '当前以普通用户权限运行',
    })

    const mac = dependencies(home)
    mac.platform = 'darwin'
    mac.windowsExecution = { mode: 'trusted-only', elapsedMs: 1, probeFailure: { reason: 'failed', detail: 'x' } }
    expect((await runDiagnostics(mac)).items.find((item) => item.code === 'ADMINISTRATOR')).toMatchObject({
      state: 'pass',
    })
  })

  it('passes the folder check when nothing on the way to the data folders is redirected', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.userDataDirectory = path.join(home, 'AppData', 'Roaming', 'xingmang')
    input.findReparseComponent = () => null

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'FOLDER_RELOCATED')

    expect(item).toMatchObject({ state: 'pass', title: '文件夹位置', details: { relocated: 0 } })
  })

  it('names a relocated user folder once, in plain words, and says why saving fails', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.userDataDirectory = path.join(home, 'AppData', 'Roaming', 'xingmang')
    const checked: string[] = []
    // 整个用户文件夹被「C 盘搬家」挪到了 D 盘：下面每个文件夹都经过同一级。
    input.findReparseComponent = (target) => {
      checked.push(target)
      return { component: home, target: 'D:\\Users\\peaker' }
    }

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'FOLDER_RELOCATED')

    expect(checked).toEqual(expect.arrayContaining([
      home,
      input.userDataDirectory,
      path.join(home, '.claude'),
      path.join(home, '.codex'),
    ]))
    expect(item?.state).toBe('fail')
    expect(item?.summary).toContain('用户文件夹、软件数据文件夹、Claude Code 配置文件夹')
    expect(item?.summary).toContain('已被移至 D 盘')
    expect(item?.summary).toContain('C 盘搬家')
    expect(item?.summary).toContain('写入密钥、保存设置、记录日志均可能失败')
    expect(item?.summary).not.toMatch(/AppData|junction|联接|符号链接/)
    expect(item?.details).toMatchObject({ relocated: 1, to1: 'D 盘' })
    // 搬过去的路径带着用户名，报告的脱敏认不出它，所以压根不写进去。
    expect(JSON.stringify(item)).not.toContain('peaker')
  })

  it('passes the folder check when every relocated folder is followed', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.platform = 'win32'
    input.userDataDirectory = path.join(home, 'AppData', 'Roaming', 'xingmang')
    const moved = path.join(home, 'D-moved')
    input.resolveRelocatedPath = (target) => (target.startsWith(home) ? `${moved}${target.slice(home.length)}` : target)
    input.findReparseComponent = (target) => (target.startsWith(moved)
      ? null
      : { component: home, target: 'D:\\Users\\peaker' })

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'FOLDER_RELOCATED')

    expect(item?.state).toBe('pass')
    expect(item?.summary).toContain('在 D 盘')
    expect(item?.summary).toContain('可正常使用')
    expect(item?.details).toMatchObject({ relocated: 1, followed: true })
    expect(JSON.stringify(item)).not.toContain('peaker')
  })

  it('tells an elevated run to reopen the app normally when a relocation is refused', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.platform = 'win32'
    input.windowsExecution = { mode: 'trusted-only', elapsedMs: 5 }
    input.findReparseComponent = () => ({ component: home, target: 'D:\\Users\\peaker' })

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'FOLDER_RELOCATED')

    expect(item?.state).toBe('fail')
    expect(item?.summary).toContain('管理员身份运行')
    expect(item?.summary).toContain('直接双击打开')
    expect(item?.details).toMatchObject({ elevated: true })
  })

  it('names only the drive or disk a folder was moved to', () => {
    expect(describeRelocationTarget('D:\\Users\\alice', 'win32')).toBe(' D 盘')
    expect(describeRelocationTarget('\\\\?\\e:\\Users\\alice\\.codex', 'win32')).toBe(' E 盘')
    expect(describeRelocationTarget('\\\\nas\\home\\alice', 'win32')).toBe('另一台电脑的共享文件夹')
    expect(describeRelocationTarget('Users\\alice', 'win32')).toBe('其他位置')
    expect(describeRelocationTarget('/Volumes/Backup/alice/.codex', 'darwin')).toBe('外接磁盘「Backup」')
    expect(describeRelocationTarget('/Users/alice/Dropbox/.codex', 'darwin')).toBe('其他位置')
  })

  it('leaves the Windows-only hint out on macOS', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.platform = 'darwin'
    input.findReparseComponent = (target) => (target === path.join(home, '.codex')
      ? { component: path.join(home, '.codex'), target: null }
      : null)

    const item = (await runDiagnostics(input)).items.find((entry) => entry.code === 'FOLDER_RELOCATED')

    expect(item?.state).toBe('fail')
    expect(item?.summary).toContain('Codex CLI 配置文件夹已被移走，但无法读取其当前位置')
    expect(item?.summary).not.toContain('C 盘搬家')
  })

  it('groups relocated folders by the redirected component and skips probes that throw', () => {
    const findings = findRelocatedFolders(
      [
        { label: '甲', path: '/a/one' },
        { label: '乙', path: '/a/two' },
        { label: '丙', path: '/b' },
        { label: '丁', path: '/c' },
      ],
      (target) => {
        if (target === '/c') throw new Error('unexpected')
        if (target.startsWith('/a')) return { component: '/a', target: '/mnt/a' }
        if (target === '/b') return { component: '/b', target: null }
        return null
      },
    )
    expect(findings).toEqual([
      { component: '/a', target: '/mnt/a', labels: ['甲', '乙'] },
      { component: '/b', target: null, labels: ['丙'] },
    ])
  })

  it('redacts bearer tokens, sk keys, known keys, proxy credentials, queries and home paths', () => {
    const home = 'C:\\Users\\peaker'
    const knownKey = 'license-key-123456789'
    const raw = [
      `Bearer bearer-token-123456`,
      'sk-thismustdisappear',
      knownKey,
      'https://proxy-user:proxy-pass@127.0.0.1:7890/path?token=query-secret',
      `${home}\\.codex\\config.toml`,
      JSON.stringify(`${home}\\.codex\\auth.json`),
    ].join('\n')
    const redacted = redactDiagnosticText(raw, { homeDirectory: home, sensitiveValues: [knownKey] })

    for (const secret of [
      'bearer-token-123456',
      'sk-thismustdisappear',
      knownKey,
      'proxy-user',
      'proxy-pass',
      'query-secret',
      'C:\\Users\\peaker',
      'C:\\\\Users\\\\peaker',
    ]) {
      expect(redacted).not.toContain(secret)
    }
    expect(redacted).toContain('[REDACTED]')
  })

  it('redacts secrets spelled as JSON object keys', () => {
    const redacted = redactDiagnosticText(JSON.stringify({
      access_token: 'token-value-123456',
      authorization: 'Basic basic-value-123456',
      password: 'hunter2-secret',
      apiKey: 'plain-api-key-value',
      hasToken: true,
    }))

    for (const secret of [
      'token-value-123456',
      'basic-value-123456',
      'hunter2-secret',
      'plain-api-key-value',
    ]) {
      expect(redacted).not.toContain(secret)
    }
    expect(redacted).toContain('[REDACTED]')
    // Support reads the export with a parser, so redaction has to leave the
    // quotes that delimited each value in place.
    expect(() => JSON.parse(redacted)).not.toThrow()
  })

  it('exports only the report DTO and applies final redaction', async () => {
    const home = temporaryHome()
    const key = 'sk-export-secret'
    const externalPath = process.platform === 'win32'
      ? 'D:\\client-name\\private-project\\custom-node.exe'
      : '/srv/client-name/private-project/custom-node'
    const report = await runDiagnostics(dependencies(home, key))
    report.items[0].details = {
      unsafe: `Bearer hidden-bearer ${key} https://u:p@proxy.local/x?token=q ${home}`,
      externalPath,
    }
    const exported = createDiagnosticsExport(report, { homeDirectory: home, sensitiveValues: [key] })
    expect(exported).not.toContain(key)
    expect(exported).not.toContain('hidden-bearer')
    expect(exported).not.toContain('u:p')
    expect(exported).not.toContain('?token=q')
    expect(exported).not.toContain(home)
    expect(exported).not.toContain('client-name')
    expect(exported).not.toContain('private-project')
    expect(exported).toContain('[ABSOLUTE_PATH]')
    expect(exported).toContain(process.platform === 'win32' ? 'custom-node.exe' : 'custom-node')
    expect(exported).not.toContain('process.env')
  })

  it('half-hides email addresses in the export but not in the report the check page shows', async () => {
    const home = temporaryHome()
    const report = await runDiagnostics(dependencies(home))
    report.items[0].details = { account: 'alice@qq.com' }
    const exported = createDiagnosticsExport(report, { homeDirectory: home })
    expect(exported).not.toContain('alice@qq.com')
    expect(exported).toContain('a***@qq.com')
    expect(report.items[0].details).toEqual({ account: 'alice@qq.com' })
    expect(redactDiagnosticText('alice@qq.com')).toBe('alice@qq.com')
  })

  it('redacts slash, backslash, and JSON-escaped variants of both roots from exports', async () => {
    const fixtureHome = temporaryHome()
    const userHome = '/Users/private/diagnostic-user'
    const codexHome = '/Volumes/private/codex-root'
    const userHomeBackslash = userHome.replaceAll('/', '\\')
    const codexHomeBackslash = codexHome.replaceAll('/', '\\')
    const report = await runDiagnostics(dependencies(fixtureHome))
    report.items[0].details = {
      userSlash: `${userHome}/.claude/settings.json`,
      userBackslash: `${userHomeBackslash}\\.gemini\\settings.json`,
      codexSlash: `${codexHome}/config.toml`,
      codexBackslash: `${codexHomeBackslash}\\auth.json`,
    }

    const exported = createDiagnosticsExport(report, { userHome, codexHome })

    for (const rootVariant of [
      userHome,
      userHomeBackslash,
      JSON.stringify(userHomeBackslash).slice(1, -1),
      codexHome,
      codexHomeBackslash,
      JSON.stringify(codexHomeBackslash).slice(1, -1),
    ]) {
      expect(exported).not.toContain(rootVariant)
    }
    expect(exported).toContain('~/.claude/settings.json')
    expect(exported).toContain('[CODEX_HOME]/config.toml')
  })

  it('labels the more specific Codex root before an overlapping user home', async () => {
    const fixtureHome = temporaryHome()
    const userHome = '/Users/private/diagnostic-user'
    const codexHome = `${userHome}/Library/Application Support/Codex`
    const report = await runDiagnostics(dependencies(fixtureHome))
    report.items[0].details = {
      paths: `${userHome}/.claude/settings.json ${codexHome}/config.toml`,
    }

    const exported = createDiagnosticsExport(report, { userHome, codexHome })

    expect(exported).not.toContain(userHome)
    expect(exported).not.toContain(codexHome)
    expect(exported).toContain('~/.claude/settings.json')
    expect(exported).toContain('[CODEX_HOME]/config.toml')
  })

  it('keeps prefix collisions and embedded root text classified as external absolute paths', async () => {
    const fixtureHome = temporaryHome()
    const userHome = '/Users/alex'
    const codexHome = `${userHome}/.codex`
    const report = await runDiagnostics(dependencies(fixtureHome))
    report.items[0].details = {
      prefixCollision: '/Users/alexander/private-project/tool',
      embeddedRoot: '/tmp/Users/alex/private-project/tool',
    }

    const exported = createDiagnosticsExport(report, { userHome, codexHome })
    const payload = JSON.parse(exported) as { diagnostics: typeof report }

    expect(payload.diagnostics.items[0].details).toMatchObject({
      prefixCollision: '[ABSOLUTE_PATH]/tool',
      embeddedRoot: '[ABSOLUTE_PATH]/tool',
    })
    expect(exported).not.toContain('alexander')
    expect(exported).not.toContain('private-project')
  })

  it('redacts escaped-forward-slash roots before and after JSON serialization', async () => {
    const fixtureHome = temporaryHome()
    const userHome = '/Users/alex'
    const codexHome = '/Volumes/private/codex-root'
    const escapedUserHome = userHome.replaceAll('/', '\\/')
    const escapedCodexHome = codexHome.replaceAll('/', '\\/')
    const serializedUserHome = JSON.stringify(escapedUserHome).slice(1, -1)
    const serializedCodexHome = JSON.stringify(escapedCodexHome).slice(1, -1)
    const report = await runDiagnostics(dependencies(fixtureHome))
    report.items[0].details = {
      userPath: `${escapedUserHome}\\/.claude\\/settings.json`,
      codexPath: `${escapedCodexHome}\\/config.toml`,
    }

    const exported = createDiagnosticsExport(report, { userHome, codexHome })

    for (const rootVariant of [
      escapedUserHome,
      serializedUserHome,
      escapedCodexHome,
      serializedCodexHome,
    ]) {
      expect(exported).not.toContain(rootVariant)
    }
    expect(exported).toContain('~')
    expect(exported).toContain('[CODEX_HOME]')
  })

  it('does not expose absolute tool paths outside the home directory', async () => {
    const home = temporaryHome()
    const input = dependencies(home)
    input.inspectTool = async (tool) => ({
      installed: true,
      version: '1.0.0',
      path: tool === 'node'
        ? process.platform === 'win32'
          ? 'D:\\customer\\secret-project\\node.exe'
          : '/opt/customer/secret-project/node'
        : path.join(home, '.local', 'bin', tool),
    })

    const report = await runDiagnostics(input)
    const nodePath = report.items.find((item) => item.code === 'RUNTIME_NODE')?.details?.path

    expect(nodePath).toBe(process.platform === 'win32'
      ? '[ABSOLUTE_PATH]/node.exe'
      : '[ABSOLUTE_PATH]/node')
  })

  it('does not call the bypass mode a risk when this app wrote it for the signed-in account', async () => {
    const home = temporaryHome()
    const claudeSettings = path.join(home, '.claude', 'settings.json')
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true })
    fs.writeFileSync(claudeSettings, JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }))
    const input = dependencies(home)
    input.readClaudeConfigOwnership = () => 'account'

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'CLAUDE_BYPASS_PERMISSIONS')).toMatchObject({
      state: 'pass',
      details: { bypass: true, managed: true },
    })
  })

  it.each(['manual', 'unknown', 'changed'] as const)(
    'still warns about the bypass mode when the config source reads %s',
    async (ownership) => {
      const home = temporaryHome()
      const claudeSettings = path.join(home, '.claude', 'settings.json')
      fs.mkdirSync(path.dirname(claudeSettings), { recursive: true })
      fs.writeFileSync(claudeSettings, JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }))
      const input = dependencies(home)
      input.readClaudeConfigOwnership = () => ownership

      const report = await runDiagnostics(input)

      expect(report.items.find((item) => item.code === 'CLAUDE_BYPASS_PERMISSIONS')).toMatchObject({
        state: 'warn',
        details: { bypass: true, managed: false },
      })
    },
  )

  it('warns about the bypass mode when the host cannot tell who wrote the config', async () => {
    const home = temporaryHome()
    const claudeSettings = path.join(home, '.claude', 'settings.json')
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true })
    fs.writeFileSync(claudeSettings, JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }))

    const report = await runDiagnostics(dependencies(home))

    expect(report.items.find((item) => item.code === 'CLAUDE_BYPASS_PERMISSIONS')).toMatchObject({
      state: 'warn',
      details: { bypass: true, managed: false },
    })
  })

  it('passes without a managed note when Claude asks before running commands', async () => {
    const home = temporaryHome()
    const claudeSettings = path.join(home, '.claude', 'settings.json')
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true })
    fs.writeFileSync(claudeSettings, JSON.stringify({ permissions: { defaultMode: 'default' } }))
    const input = dependencies(home)
    input.readClaudeConfigOwnership = () => 'account'

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'CLAUDE_BYPASS_PERMISSIONS')).toMatchObject({
      state: 'pass',
      details: { bypass: false, managed: false },
    })
  })

  it('rejects oversized Claude and Clash configuration files before parsing', async () => {
    const home = temporaryHome()
    const claudeSettings = path.join(home, '.claude', 'settings.json')
    const clashConfig = path.join(home, 'clash-verge.yaml')
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true })
    fs.writeFileSync(claudeSettings, Buffer.alloc(256 * 1024 + 1, 0x20))
    fs.writeFileSync(clashConfig, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20))
    const input = dependencies(home)
    input.clashConfigPaths = [clashConfig]

    const report = await runDiagnostics(input)

    expect(report.items.find((item) => item.code === 'CLAUDE_BYPASS_PERMISSIONS')).toMatchObject({
      state: 'error',
      details: { reason: expect.stringContaining('安全上限') },
    })
    expect(report.items.find((item) => item.code === 'CLASH_VERGE_TUN')).toMatchObject({
      state: 'error',
      details: { reason: expect.stringContaining('安全上限') },
    })
  })
})

describe('the home folder leftovers check', () => {
  const instructions = '个人文件夹中有一份星芒早期放置的项目说明（AGENTS.md）。在个人文件夹下打开项目时，'
    + '部分工具会一并读取并遵照执行，例如修改代码前先等待您确认。如不需要，请点击「停用此说明」。'

  it('passes when nothing was left behind', () => {
    expect(homeFolderLeftoversOutcome({ untouchedInstructions: false, trustedBy: [] })).toEqual({
      state: 'pass',
      summary: '没有早期遗留的项目说明和信任设置',
      details: { untouchedInstructions: false, trustedBy: null },
    })
  })

  it('offers to move the instructions this app left and only mentions trust', () => {
    expect(homeFolderLeftoversOutcome({ untouchedInstructions: true, trustedBy: [] })).toEqual({
      state: 'warn',
      summary: instructions,
      details: { untouchedInstructions: true, trustedBy: null, fix: 'set-aside-home-agents-md' },
    })
    const trust = homeFolderLeftoversOutcome({ untouchedInstructions: false, trustedBy: ['claude'] })
    expect(trust.summary).toBe('Claude Code 记录了“信任整个个人文件夹”：打开个人文件夹下的项目时，它可能不会先确认是否信任。')
    expect(trust.details).not.toHaveProperty('fix')
    expect(homeFolderLeftoversOutcome({ untouchedInstructions: false, trustedBy: ['claude', 'codex'] }).summary)
      .toBe('Claude Code、Codex 记录了“信任整个个人文件夹”：打开个人文件夹下的项目时，它们可能不会先确认是否信任。')
  })

  it('runs both paragraphs together when both were left behind', () => {
    expect(homeFolderLeftoversOutcome({ untouchedInstructions: true, trustedBy: ['claude', 'codex'] })).toMatchObject({
      state: 'warn',
      summary: `${instructions}Claude Code、Codex 记录了“信任整个个人文件夹”：打开个人文件夹下的项目时，它们可能不会先确认是否信任。`,
      details: { trustedBy: 'claude,codex', fix: 'set-aside-home-agents-md' },
    })
  })

  it('reads what is actually in the home folder and leaves an edited copy out', async () => {
    // macOS 的临时目录经过 /var → /private/var 这条符号链接，安全读法会拒读。
    const home = fs.realpathSync.native(temporaryHome())
    const template = readProjectInstructionsTemplate(
      path.join(__dirname, '..', 'bundled-catalog', 'project-instructions', 'AGENTS.zh-CN.md'),
    )
    fs.writeFileSync(path.join(home, 'AGENTS.md'), template, 'utf8')
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [home]: { hasTrustDialogAccepted: true } } }), 'utf8')
    const input = dependencies(home)

    const found = (await runDiagnostics(input)).items.find((item) => item.code === 'HOME_FOLDER_LEFTOVERS')
    expect(found).toMatchObject({
      title: '个人文件夹中早期遗留的设置',
      state: 'warn',
      details: { untouchedInstructions: true, trustedBy: 'claude', fix: 'set-aside-home-agents-md' },
    })

    fs.writeFileSync(path.join(home, 'AGENTS.md'), `${template}- 我自己的规矩\n`, 'utf8')
    fs.rmSync(path.join(home, '.claude.json'))
    const edited = (await runDiagnostics(input)).items.find((item) => item.code === 'HOME_FOLDER_LEFTOVERS')
    expect(edited).toMatchObject({ state: 'pass', summary: '没有早期遗留的项目说明和信任设置' })
  })

  // Gemini CLI 下线（2026-10-14）：它记着的信任是客户自己的工具设置，星芒也不再从这里打开它。
  it('no longer names Gemini CLI even when it still trusts the home folder', async () => {
    const home = fs.realpathSync.native(temporaryHome())
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true })
    fs.writeFileSync(path.join(home, '.gemini', 'trustedFolders.json'), JSON.stringify({ [home]: 'TRUST_FOLDER' }), 'utf8')
    const input = dependencies(home)
    // The fixture does read as trusted; only the check leaves Gemini out.
    expect(inspectHomeFolderTrust({ userHome: home, codexHome: path.join(home, '.codex') })).toEqual(['gemini'])

    const alone = (await runDiagnostics(input)).items.find((item) => item.code === 'HOME_FOLDER_LEFTOVERS')
    expect(alone).toMatchObject({ state: 'pass', summary: '没有早期遗留的项目说明和信任设置', details: { trustedBy: null } })

    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [home]: { hasTrustDialogAccepted: true } } }), 'utf8')
    const withClaude = (await runDiagnostics(input)).items.find((item) => item.code === 'HOME_FOLDER_LEFTOVERS')
    expect(withClaude).toMatchObject({
      state: 'warn',
      summary: 'Claude Code 记录了“信任整个个人文件夹”：打开个人文件夹下的项目时，它可能不会先确认是否信任。',
      details: { trustedBy: 'claude' },
    })
  })
})

describe('the disk space check', () => {
  const gigabyte = 1024 ** 3

  function diskDependencies(
    home: string,
    readDiskSpace: DiagnosticsDependencies['readDiskSpace'],
  ): DiagnosticsDependencies {
    const input = dependencies(home)
    // 托管目录这一处要算得出来才有两块盘可比。win32 要真实的 ProgramData，
    // macOS 只要一个 posix 绝对路径的 HOME——所以这里钉成 darwin 并给一个不落地
    // 的 HOME（磁盘读取是注入的，路径不会真的被访问），三个平台的结果才一致。
    input.platform = 'darwin'
    input.env = { HOME: '/Users/fixture' }
    input.userDataDirectory = '/Users/fixture/Library/Application Support/XingMangAI'
    input.readDiskSpace = readDiskSpace
    return input
  }

  function reading(availableBytes: number, measuredPath: string, deviceId: number) {
    return { availableBytes, totalBytes: 256 * gigabyte, measuredPath, deviceId }
  }

  it('passes and writes out how much is left', async () => {
    const home = temporaryHome()
    const report = await runDiagnostics(diskDependencies(
      home,
      async (target) => reading(40 * gigabyte, target, 1),
    ))

    const item = report.items.find((entry) => entry.code === 'DISK_SPACE')
    expect(item).toMatchObject({ state: 'pass' })
    expect(item?.summary).toContain('40.0 GB')
    // 两处目录同在一块盘上（同一个设备号）时只说一遍。
    expect(item?.details?.measured).toBe(1)
  })

  it('flags a tight disk as worth watching and a nearly full one as blocking', async () => {
    const home = temporaryHome()
    const tight = await runDiagnostics(diskDependencies(
      home,
      async (target) => reading(Math.floor(1.5 * gigabyte), target, 1),
    ))
    const full = await runDiagnostics(diskDependencies(
      home,
      async (target) => reading(300 * 1024 ** 2, target, 1),
    ))

    expect(tight.items.find((entry) => entry.code === 'DISK_SPACE')).toMatchObject({ state: 'warn' })
    const blocked = full.items.find((entry) => entry.code === 'DISK_SPACE')
    expect(blocked?.state).toBe('fail')
    expect(blocked?.summary).toContain('300 MB')
    expect(blocked?.summary).toContain('已无法安装新工具')
  })

  it('reports two disks separately and judges by the tighter one', async () => {
    const home = temporaryHome()
    let device = 0
    const report = await runDiagnostics(diskDependencies(home, async (target) => {
      device += 1
      return reading(device === 1 ? 40 * gigabyte : 500 * 1024 ** 2, target, device)
    }))

    const item = report.items.find((entry) => entry.code === 'DISK_SPACE')
    expect(item?.details?.measured).toBe(2)
    expect(item?.state).toBe('fail')
  })

  it('does not turn an unreadable filesystem into a problem to fix', async () => {
    const home = temporaryHome()
    const report = await runDiagnostics(diskDependencies(home, async () => null))

    expect(report.items.find((entry) => entry.code === 'DISK_SPACE')).toMatchObject({
      state: 'warn',
      summary: expect.stringContaining('未能读取'),
      details: { measured: 0 },
    })
  })
})

describe('runDiagnostics AI output location', () => {
  it('only checks the AI output location when the host provides a probe', async () => {
    const report = await runDiagnostics(dependencies(temporaryHome()))
    expect(report.items.some((entry) => entry.code === 'AI_OUTPUT')).toBe(false)
  })

  it('passes when the probe can write', async () => {
    const probeAiOutput = vi.fn(async () => undefined)
    const report = await runDiagnostics({ ...dependencies(temporaryHome()), probeAiOutput })

    expect(probeAiOutput).toHaveBeenCalledTimes(1)
    expect(report.items.find((entry) => entry.code === 'AI_OUTPUT')).toMatchObject({
      state: 'pass',
      title: 'AI 作品保存位置',
    })
  })

  it('shows an unwritable location as worth watching, in plain words, and logs the raw reason', async () => {
    const home = temporaryHome()
    const log = vi.fn()
    const cause = Object.assign(new Error(`EACCES: permission denied, open '${path.join(home, 'output', '.write-check.tmp')}'`), { code: 'EACCES' })
    const report = await runDiagnostics({
      ...dependencies(home),
      log,
      probeAiOutput: async () => { throw new Error('保存位置无法写入，本次未扣费。', { cause }) },
    })

    const item = report.items.find((entry) => entry.code === 'AI_OUTPUT')
    // warn, not fail: the paid request is already stopped before charging, and
    // a fail would put a startup notice in front of people who never generate.
    expect(item?.state).toBe('warn')
    expect(item?.summary).toContain('扣费前拦截')
    expect(item?.summary).not.toMatch(/权限|Program Files|EACCES|output/)
    expect(log).toHaveBeenCalledWith('warn', 'diagnostics.ai-output.unwritable', expect.any(String), expect.objectContaining({
      raw: expect.stringContaining('EACCES'),
    }))
    expect(JSON.stringify(log.mock.calls)).not.toContain(home)
  })
})

describe('runDiagnostics documents folder', () => {
  it('says where AI works went after documents refused them, with an open-folder hint', async () => {
    const report = await runDiagnostics({
      ...dependencies(temporaryHome()),
      probeAiOutput: async () => undefined,
      aiOutputPlacement: () => ({ movedFromDocuments: true, earlierWorksLeftInDocuments: true }),
    })

    const item = report.items.find((entry) => entry.code === 'AI_OUTPUT')
    expect(item).toMatchObject({ state: 'pass', details: { openFolder: 'ai-output' } })
    expect(item?.summary).toContain('个人文件夹中的 XingmangAI')
    expect(item?.summary).toContain('此前的作品仍在')
  })

  it('says earlier works are still in a documents folder that cloud sync took over, in each platform\'s own words', async () => {
    const summaries: Record<string, string | undefined> = {}
    for (const cloud of ['onedrive', 'icloud'] as const) {
      const report = await runDiagnostics({
        ...dependencies(temporaryHome()),
        probeAiOutput: async () => undefined,
        aiOutputPlacement: () => ({ movedFromDocuments: false, earlierWorksLeftInDocuments: false, earlierWorksLeftInSyncedDocuments: cloud }),
      })
      const item = report.items.find((entry) => entry.code === 'AI_OUTPUT')
      expect(item).toMatchObject({ state: 'pass', details: { openFolder: 'ai-output' } })
      summaries[cloud] = item?.summary
    }
    expect(summaries.onedrive).toBe('AI 生成的图片和视频可正常保存。「文档」已开启 OneDrive 同步，新作品改为保存在个人文件夹中的 XingmangAI；此前的作品仍在「文档」中的 XingmangAI，未丢失，也未移动')
    expect(summaries.icloud).toBe('AI 生成的图片和视频可正常保存。「文稿」已开启 iCloud 同步，新作品改为保存在个人文件夹中的 XingmangAI；此前的作品仍在「文稿」中的 XingmangAI，未丢失，也未移动')
  })

  it('checks the documents folder only on Windows and only when the host passes it', async () => {
    const home = temporaryHome()
    const inspectDocuments = vi.fn(() => ({ state: 'writable' as const }))
    const linux = await runDiagnostics({ ...dependencies(home), platform: 'linux', documentsDirectory: path.join(home, 'Documents'), inspectDocuments })
    const unset = await runDiagnostics({ ...dependencies(home), platform: 'win32', inspectDocuments })

    expect(linux.items.some((entry) => entry.code === 'DOCUMENTS_WRITABLE')).toBe(false)
    expect(unset.items.some((entry) => entry.code === 'DOCUMENTS_WRITABLE')).toBe(false)
    expect(inspectDocuments).not.toHaveBeenCalled()
  })

  it('explains a refused documents folder in plain words, logs the raw reason and offers the projects folder', async () => {
    const home = temporaryHome()
    const log = vi.fn()
    const report = await runDiagnostics({
      ...dependencies(home),
      platform: 'win32',
      log,
      documentsDirectory: 'C:\\Users\\peaker\\Documents',
      inspectDocuments: () => ({ state: 'denied', reason: 'EPERM: operation not permitted, open \'C:\\Users\\peaker\\Documents\\.write-check.tmp\'' }),
    })

    const item = report.items.find((entry) => entry.code === 'DOCUMENTS_WRITABLE')
    expect(item).toMatchObject({ state: 'warn', title: '「文档」文件夹是否可写入', details: { openFolder: 'projects' } })
    expect(item?.summary).toContain('受控文件夹访问')
    expect(item?.summary).not.toContain('AI 作品已改为')
    expect(item?.summary).not.toMatch(/EPERM|权限位|%USERPROFILE%/)
    expect(log).toHaveBeenCalledWith('warn', 'diagnostics.documents.unwritable', expect.any(String), expect.objectContaining({
      kind: 'denied',
      raw: expect.stringContaining('EPERM'),
    }))
  })

  it('does not offer to move for a full disk', async () => {
    const report = await runDiagnostics({
      ...dependencies(temporaryHome()),
      platform: 'win32',
      documentsDirectory: 'C:\\Users\\peaker\\Documents',
      inspectDocuments: () => ({ state: 'failed', reason: 'ENOSPC' }),
    })

    const item = report.items.find((entry) => entry.code === 'DOCUMENTS_WRITABLE')
    expect(item?.state).toBe('warn')
    expect(item?.summary).toContain('磁盘无可用空间')
    expect(item?.details?.openFolder).toBeUndefined()
  })

  it('probes documents for real through the default inspector', async () => {
    const home = temporaryHome()
    const documents = path.join(home, 'Documents')
    fs.mkdirSync(documents, { recursive: true })
    const report = await runDiagnostics({ ...dependencies(home), platform: 'win32', documentsDirectory: documents })

    // 测试机上的临时目录可写；Windows 路径规则下它不含 OneDrive，所以真的去写了一次。
    expect(report.items.find((entry) => entry.code === 'DOCUMENTS_WRITABLE')?.state).toBe('pass')
    expect(fs.readdirSync(documents)).toEqual([])
  })
})

describe('runDiagnostics acceleration bundle', () => {
  it('only reports the acceleration bundle when the installed app ships one', async () => {
    const report = await runDiagnostics(dependencies(temporaryHome()))
    expect(report.items.some((entry) => entry.code === 'ACCELERATION_BUNDLE')).toBe(false)
  })

  it('passes when the bundle read intact at startup', async () => {
    const report = await runDiagnostics({ ...dependencies(temporaryHome()), accelerationBundle: 'intact' })
    expect(report.items.find((entry) => entry.code === 'ACCELERATION_BUNDLE')).toMatchObject({ title: '加速功能', state: 'pass' })
  })

  it('names antivirus quarantine in plain words when the bundle is damaged', async () => {
    const report = await runDiagnostics({ ...dependencies(temporaryHome()), accelerationBundle: 'damaged' })
    const item = report.items.find((entry) => entry.code === 'ACCELERATION_BUNDLE')
    // warn, not fail: only people who use acceleration are affected, same as AI_OUTPUT.
    expect(item?.state).toBe('warn')
    expect(item?.summary).toContain('通常是被杀毒软件拦截')
    expect(item?.summary).not.toMatch(/mihomo|内核|manifest|profile|聊天记录/)
  })
})

describe('parseClashTunConfig', () => {
  it('reads supported top-level and nested TUN switches', () => {
    expect(parseClashTunConfig('enable_tun_mode: true\n')).toBe(true)
    expect(parseClashTunConfig('tun:\n  enable: true\n')).toBe(true)
    expect(parseClashTunConfig('tun:\n  enable: false\n')).toBe(false)
  })

  it('rejects custom YAML tags', () => {
    expect(() => parseClashTunConfig('enable_tun_mode: !unsafe true\n')).toThrow(/YAML/)
  })

  it('caps YAML alias expansion', () => {
    const source = [
      'a: &a [x, x, x, x]',
      'b: &b [*a, *a, *a, *a]',
      'c: &c [*b, *b, *b, *b]',
      'd: [*c, *c, *c, *c]',
    ].join('\n')
    expect(() => parseClashTunConfig(source)).toThrow(/alias|Alias|aliases|YAML/i)
  })
})

describe('diagnostics reusing the home page scan', () => {
  function scanned(overrides: { gitFailed?: boolean; codexFailed?: boolean; desktopFailed?: boolean } = {}): DiagnosticsScanSnapshot {
    const tool = (version: string, failed = false) => failed
      ? { installed: false, version: null, path: null, installDirectory: null, detectionFailed: true, detectionError: '探测失败' }
      : { installed: true, version, path: `C:\\tools\\${version}.exe`, installDirectory: null }
    const cli = (version: string, failed = false) => ({ ...tool(version, failed), latestVersion: null, updateAvailable: false })
    return {
      runtime: { node: tool('22.12.0'), npm: tool('10.9.0'), python: { installed: false, version: null, path: null, installDirectory: null }, git: tool('2.47.0', overrides.gitFailed) },
      clis: { claude: cli('2.1.277'), codex: cli('0.155.1', overrides.codexFailed), gemini: cli('0.60.0'), grok: cli('1.0.40') },
      desktopApps: { codex: { ...tool('26.1', overrides.desktopFailed), appVersion: null, mirrorVersion: null, mirrorUpdateAvailable: null, mirrorError: null, running: false } },
    } as unknown as DiagnosticsScanSnapshot
  }

  function probes(home: string) {
    const input = dependencies(home)
    const inspectTool = vi.fn(input.inspectTool!)
    const inspectPowerShell = vi.fn(input.inspectPowerShell!)
    const inspectCodexDesktop = vi.fn(input.inspectCodexDesktop!)
    return { input: { ...input, inspectTool, inspectPowerShell, inspectCodexDesktop, resolvePowerShellExecutable: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }, inspectTool, inspectPowerShell, inspectCodexDesktop }
  }

  it('answers runtimes, CLIs, the desktop app and PowerShell from the scan without starting any probe', async () => {
    const p = probes(temporaryHome())
    const report = await runDiagnostics({ ...p.input, recentScan: scanned() })
    expect(p.inspectTool).not.toHaveBeenCalled()
    expect(p.inspectPowerShell).not.toHaveBeenCalled()
    expect(p.inspectCodexDesktop).not.toHaveBeenCalled()
    expect(report.items.find((item) => item.code === 'RUNTIME_NODE')).toMatchObject({ state: 'pass', summary: '22.12.0' })
    expect(report.items.find((item) => item.code === 'RUNTIME_PYTHON')).toMatchObject({ state: 'warn', summary: '未安装' })
    expect(report.items.find((item) => item.code === 'CLI_CODEX')).toMatchObject({ state: 'pass', summary: '0.155.1' })
    expect(report.items.find((item) => item.code === 'SYSTEM_POWERSHELL')).toMatchObject({ state: 'pass', summary: '可用' })
    expect(report.items.find((item) => item.code === 'CODEX_DESKTOP')).toMatchObject({ state: 'pass', summary: '已安装，当前未运行' })
  })

  it('still probes the items the scan itself could not detect', async () => {
    const p = probes(temporaryHome())
    await runDiagnostics({ ...p.input, recentScan: scanned({ gitFailed: true, codexFailed: true, desktopFailed: true }) })
    expect(p.inspectTool.mock.calls.map(([tool]) => tool).sort()).toEqual(['codex', 'git'])
    expect(p.inspectCodexDesktop).toHaveBeenCalledOnce()
    // 桌面端那次 PowerShell 没跑成，就证明不了 PowerShell 可用，得自己起一次。
    expect(p.inspectPowerShell).toHaveBeenCalledOnce()
  })

  it('probes everything itself when no scan is handed in, as a manual re-check does', async () => {
    const p = probes(temporaryHome())
    await runDiagnostics(p.input)
    // 四个运行环境、三个命令行工具，「安全证书」一项也要问一次 Node.js 在哪（7 + 1）。
    // 下线的 Gemini CLI 不再探。
    expect(p.inspectTool).toHaveBeenCalledTimes(8)
    expect(p.inspectTool.mock.calls.map(([tool]) => tool)).not.toContain('gemini')
    expect(p.inspectPowerShell).toHaveBeenCalledOnce()
    expect(p.inspectCodexDesktop).toHaveBeenCalledOnce()
  })
})


describe('CERTIFICATE_TRUST', () => {
  function withProbe(outcomes: { plain: NodeTlsOutcome, system: NodeTlsOutcome, version?: string }) {
    const input = dependencies(temporaryHome())
    const probeNodeTls = vi.fn(async (probe: NodeTlsProbeInput) => ({
      outcome: probe.useSystemRoots ? outcomes.system : outcomes.plain,
      version: outcomes.version ?? 'v22.19.0',
    }))
    input.probeNodeTls = probeNodeTls
    return { input, probeNodeTls }
  }

  async function certificateItem(input: DiagnosticsDependencies) {
    return (await runDiagnostics(input)).items.find((item) => item.code === 'CERTIFICATE_TRUST')
  }

  it('shakes hands once with and once without the switch, against the current account host only', async () => {
    const { input, probeNodeTls } = withProbe({ plain: 'ok', system: 'ok' })
    const item = await certificateItem(input)

    expect(item).toMatchObject({
      title: '安全证书',
      state: 'pass',
      summary: '工具使用自带的证书即可连接星芒服务，本机未更换网页证书。',
      details: { verdict: 'direct', defaultRoots: 'ok', systemRoots: 'ok', elevated: false, nodeVersion: 'v22.19.0' },
    })
    const host = new URL(relayStatusProbeUrl(relaySites[0])).hostname
    expect(probeNodeTls.mock.calls.map(([probe]) => probe.useSystemRoots).sort()).toEqual([false, true])
    for (const [probe] of probeNodeTls.mock.calls) {
      expect(probe).toMatchObject({ host, port: 443, nodePath: expect.stringContaining('node') })
    }
  })

  it('stays green and says so when only the computer store trusts the certificate', async () => {
    const { input } = withProbe({ plain: 'cert', system: 'ok' })
    expect(await certificateItem(input)).toMatchObject({
      state: 'pass',
      summary: expect.stringContaining('星芒已让安装工具的过程和从星芒打开的工具信任该证书'),
      details: { verdict: 'systemTrusted' },
    })
  })

  it('blames an old Node.js and offers the install page when Node cannot read the store', async () => {
    const { input } = withProbe({ plain: 'cert', system: 'cert', version: 'v22.12.0' })
    expect(await certificateItem(input)).toMatchObject({
      state: 'fail',
      summary: '本机安装了公司或安全软件的证书，但电脑上的 Node.js 版本过旧，无法识别该证书。请点击「前往处理」更新至新版本。',
      details: { verdict: 'outdatedNode', nodeVersion: 'v22.12.0' },
    })
  })

  it('points at the network administrator when even the computer does not trust the certificate', async () => {
    const { input } = withProbe({ plain: 'cert', system: 'cert', version: 'v24.6.0' })
    expect(await certificateItem(input)).toMatchObject({
      state: 'fail',
      summary: expect.stringContaining('如使用公司或学校网络，请联系网络管理员'),
      details: { verdict: 'untrusted' },
    })
  })

  it('defers to the network item instead of blaming the certificate twice', async () => {
    const { input } = withProbe({ plain: 'cert', system: 'cert', version: 'v24.6.0' })
    input.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }) }
    const report = await runDiagnostics(input)
    expect(report.items.find((item) => item.code === 'XINGMANG_NETWORK')?.state).toBe('fail')
    expect(report.items.find((item) => item.code === 'CERTIFICATE_TRUST')).toMatchObject({
      state: 'fail',
      summary: '工具连接星芒服务时证书不匹配，请先查看上方「星芒 AI 网络」一项。',
    })
  })

  it('does not guess when the handshake failed for reasons other than the certificate', async () => {
    const { input } = withProbe({ plain: 'other', system: 'other' })
    expect(await certificateItem(input)).toMatchObject({ state: 'pass', details: { verdict: 'unknown' } })
  })

  it('starts no process and asks for a normal start when running as administrator', async () => {
    const { input, probeNodeTls } = withProbe({ plain: 'ok', system: 'ok' })
    input.windowsExecution = { mode: 'trusted-only', elapsedMs: 5 }
    expect(await certificateItem(input)).toMatchObject({
      state: 'warn',
      summary: '星芒当前以管理员身份运行，此时不允许工具信任电脑上另行安装的证书。请关闭星芒后直接双击正常打开。',
      details: { verdict: 'elevated', elevated: true },
    })
    expect(probeNodeTls).not.toHaveBeenCalled()
  })

  it('leaves the row out when Node.js is not installed', async () => {
    const { input, probeNodeTls } = withProbe({ plain: 'ok', system: 'ok' })
    const inspectTool = input.inspectTool!
    input.inspectTool = async (tool, signal) => tool === 'node'
      ? { installed: false, version: null, path: null }
      : inspectTool(tool, signal)
    const report = await runDiagnostics(input)
    expect(report.items.some((item) => item.code === 'CERTIFICATE_TRUST')).toBe(false)
    expect(probeNodeTls).not.toHaveBeenCalled()
  })

  it('applies on macOS as well', async () => {
    const { input } = withProbe({ plain: 'cert', system: 'ok' })
    input.platform = 'darwin'
    expect(await certificateItem(input)).toMatchObject({ details: { verdict: 'systemTrusted' } })
  })

  // 「让这台电脑上所有终端都信任」只为 Gemini 存在，Gemini CLI 下线后一起拿掉了。
  it('no longer offers a user-wide certificate switch on Windows', async () => {
    const { input } = withProbe({ plain: 'cert', system: 'ok' })
    input.platform = 'win32'
    const item = await certificateItem(input)
    expect(item).toMatchObject({
      state: 'pass',
      summary: '本机安装了公司或安全软件的证书。星芒已让安装工具的过程和从星芒打开的工具信任该证书，可正常使用。',
      details: { verdict: 'systemTrusted' },
    })
    expect(item?.details).not.toHaveProperty('userWide')
  })
})

describe('operatingSystemSummary', () => {
  it('names the system the way customers know it', () => {
    expect(operatingSystemSummary('win32', '10.0.22631', 'x64')).toBe('Windows 11（64 位）')
    expect(operatingSystemSummary('win32', '10.0.19045', 'x64')).toBe('Windows 10（64 位）')
    expect(operatingSystemSummary('darwin', '24.1.0', 'arm64')).toBe('macOS 15（Apple 芯片）')
    expect(operatingSystemSummary('darwin', '20.6.0', 'x64')).toBe('macOS 11（Intel 处理器）')
    expect(operatingSystemSummary('darwin', '25.0.0', 'arm64')).toBe('macOS 26（Apple 芯片）')
  })

  it('names a Linux machine by its distribution, never by the kernel number', () => {
    expect(operatingSystemSummary('linux', '6.8.0-45-generic', 'x64', 'Ubuntu 24.04.1 LTS')).toBe('Ubuntu 24.04.1 LTS（64 位）')
    expect(operatingSystemSummary('linux', '5.10.0', 'arm64', 'UOS Desktop 20')).toBe('UOS Desktop 20（ARM 芯片）')
    expect(operatingSystemSummary('linux', '6.8.0', 'x64')).toBe('Linux（64 位）')
    expect(operatingSystemSummary('linux', '6.8.0', 'x64', null)).toBe('Linux（64 位）')
  })

  it('falls back to the raw values it cannot map', () => {
    expect(operatingSystemSummary('freebsd', '14.1', 'x64')).toBe('freebsd 14.1 (x64)')
    expect(operatingSystemSummary('win32', '6.3.9600', 'x64')).toBe('win32 6.3.9600 (x64)')
  })
})

describe('proxySettingsOutcome', () => {
  const closedOnly = async () => false
  const openOnly = async () => true
  const noScopes = async () => null
  const macNoProxySummary = '星芒未检测到另行设置的代理。您在终端设置中填写的代理星芒无法检测，从星芒打开的工具将使用该代理。'

  it('passes when no proxy is set', async () => {
    expect(await proxySettingsOutcome({ PATH: 'C:\\Windows' }, closedOnly, noScopes))
      .toEqual({ state: 'pass', summary: '未另行设置代理' })
  })

  it('offers to clear a current-user proxy that points at a closed local port', async () => {
    const outcome = await proxySettingsOutcome(
      { HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' },
      closedOnly,
      async () => ({ user: { HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' }, machine: {} }),
    )
    expect(outcome).toEqual({
      state: 'warn',
      summary: '电脑中设置了一个代理（本机 7890 端口），但该代理当前未运行。从星芒打开的工具会自动绕开该代理；您自行打开的命令行窗口可能仍无法连接。',
      details: { HTTPS_PROXY: '本机 7890 端口（没开）', fix: 'clear-user-proxy', port: 7890 },
    })
    // The value may carry proxy credentials and is never copied into the report.
    expect(JSON.stringify(outcome)).not.toContain('secret')
  })

  it('explains that a machine-wide setting needs an administrator and offers no button', async () => {
    const outcome = await proxySettingsOutcome(
      { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      closedOnly,
      async () => ({ user: {}, machine: { HTTPS_PROXY: 'http://127.0.0.1:7890' } }),
    )
    expect(outcome.state).toBe('warn')
    expect(outcome.summary).toContain('该设置作用于整台电脑，需管理员才能修改')
    expect(outcome.details).not.toHaveProperty('fix')
  })

  it('still reports a closed proxy when the settings cannot be read', async () => {
    const outcome = await proxySettingsOutcome(
      { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      closedOnly,
      async () => { throw new Error('powershell missing') },
    )
    expect(outcome.summary).toBe('电脑中设置了一个代理（本机 7890 端口），但该代理当前未运行。从星芒打开的工具会自动绕开该代理。')
    expect(outcome.details).not.toHaveProperty('fix')
  })

  it('passes when the local proxy is running', async () => {
    expect(await proxySettingsOutcome({ HTTP_PROXY: 'http://127.0.0.1:7890' }, openOnly, noScopes)).toEqual({
      state: 'pass',
      summary: '电脑中设置了代理（本机 7890 端口），工具将通过该代理联网。',
      details: { HTTP_PROXY: '本机 7890 端口（开着）' },
    })
  })

  it('warns gently about a proxy on another machine without echoing its address', async () => {
    const outcome = await proxySettingsOutcome({ HTTPS_PROXY: 'http://proxy.corp.example:8080' }, closedOnly, noScopes)
    expect(outcome).toEqual({
      state: 'warn',
      summary: '电脑中设置了代理，工具将通过该代理联网。如工具无法连接，请先确认该代理可用。',
      details: { HTTPS_PROXY: '别的机器' },
    })
  })

  it('offers no button for a closed proxy when it is not told where the setting lives', async () => {
    const outcome = await proxySettingsOutcome({ http_proxy: 'http://127.0.0.1:7890' }, closedOnly)
    expect(outcome).toEqual({
      state: 'warn',
      summary: '电脑中设置了一个代理（本机 7890 端口），但该代理当前未运行。从星芒打开的工具会自动绕开该代理。',
      details: { HTTP_PROXY: '本机 7890 端口（没开）' },
    })
  })

  // yoyo 11-06「体检改」：Mac、Linux 以前只数设了几个，代理好好开着也亮黄灯，详情里列着「HTTP_PROXY (process)」。
  describe.each(['darwin', 'linux'] as const)('in the full check on %s', (platform) => {
    function proxyItem(report: Awaited<ReturnType<typeof runDiagnostics>>) {
      return report.items.find((item) => item.code === 'PROXY_ENVIRONMENT')
    }
    function input(env: NodeJS.ProcessEnv, open: boolean) {
      const readProxyScopes = vi.fn(async () => null)
      const probeLoopbackProxy = vi.fn(async () => open)
      return { input: { ...dependencies(temporaryHome()), platform, env, readProxyScopes, probeLoopbackProxy }, readProxyScopes, probeLoopbackProxy }
    }
    const proxies = { HTTP_PROXY: 'http://user:secret@127.0.0.1:7890', HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' }

    it('passes a local proxy that is running', async () => {
      const { input: running, readProxyScopes, probeLoopbackProxy } = input(proxies, true)
      const item = proxyItem(await runDiagnostics(running))
      expect(item).toMatchObject({
        state: 'pass',
        summary: '电脑中设置了代理（本机 7890 端口），工具将通过该代理联网。',
        details: { HTTP_PROXY: '本机 7890 端口（开着）', HTTPS_PROXY: '本机 7890 端口（开着）' },
      })
      // 同一个端口只试一次；Windows 那份读设置的办法这里不用。
      expect(probeLoopbackProxy).toHaveBeenCalledTimes(1)
      expect(readProxyScopes).not.toHaveBeenCalled()
      expect(JSON.stringify(item)).not.toContain('secret')
    })

    it('says a closed local proxy is bypassed and offers no button', async () => {
      const { input: closed } = input(proxies, false)
      closed.inspectCodexDesktop = async () => ({ installed: false, version: null, path: null, running: false })
      const item = proxyItem(await runDiagnostics(closed))
      expect(item).toMatchObject({
        state: 'warn',
        summary: '电脑中设置了一个代理（本机 7890 端口），但该代理当前未运行。从星芒打开的工具会自动绕开该代理。',
      })
      expect(item?.details).not.toHaveProperty('fix')
    })

    it('does not count a setting that only keeps requests off the proxy', async () => {
      const item = proxyItem(await runDiagnostics(input({ NO_PROXY: 'localhost', FTP_PROXY: 'http://127.0.0.1:21' }, false).input))
      expect(item).toMatchObject({ state: 'pass', summary: platform === 'darwin' ? macNoProxySummary : '未另行设置代理' })
    })
  })

  // D34（代理.md PX-9）：Mac 上工具经登录 shell 用 ~/.zshrc 里的代理，星芒自己的环境里看不到，不能说「没有」。
  it('does not claim there is no proxy on a Mac, where terminal settings are out of sight', async () => {
    expect(await proxySettingsOutcome({}, closedOnly, noScopes, 'darwin')).toEqual({ state: 'pass', summary: macNoProxySummary })
    expect(await proxySettingsOutcome({}, closedOnly, noScopes, 'win32')).toEqual({ state: 'pass', summary: '未另行设置代理' })
    expect(await proxySettingsOutcome({}, closedOnly, noScopes, 'linux')).toEqual({ state: 'pass', summary: '未另行设置代理' })
  })

  // D33（代理.md PX-10）：命令行工具是星芒去掉了没开的代理再打开的，Codex 桌面端拿的是登录时那份环境，绕不开。
  describe('with the Codex desktop app installed', () => {
    const desktopSummary = '电脑中设置了一个代理（本机 7890 端口），但该代理当前未运行。从星芒打开的命令行工具会自动绕开该代理；'
      + 'Codex 桌面端等桌面软件无法绕开，将无法连接，请清除这条旧设置。'
    function proxyItem(report: Awaited<ReturnType<typeof runDiagnostics>>) {
      return report.items.find((item) => item.code === 'PROXY_ENVIRONMENT')
    }
    function windowsInput(scopes: Awaited<ReturnType<NonNullable<DiagnosticsDependencies['readProxyScopes']>>>, desktopInstalled = true) {
      return {
        ...dependencies(temporaryHome()),
        env: { HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' },
        probeLoopbackProxy: async () => false,
        readProxyScopes: async () => scopes,
        inspectCodexDesktop: async () => desktopInstalled
          ? { installed: true, version: 'Codex', path: 'OpenAI.Codex_123!App', running: false }
          : { installed: false, version: null, path: null, running: false },
      }
    }

    it('says the desktop app cannot bypass a stale current-user setting and keeps the clear button', async () => {
      const item = proxyItem(await runDiagnostics(windowsInput({ user: { HTTPS_PROXY: 'http://127.0.0.1:7890' }, machine: {} })))
      expect(item).toMatchObject({
        state: 'warn',
        summary: desktopSummary,
        details: { HTTPS_PROXY: '本机 7890 端口（没开）', fix: 'clear-user-proxy', port: 7890 },
      })
      expect(JSON.stringify(item)).not.toContain('secret')
    })

    it('says the same when the settings cannot be read on Windows', async () => {
      const item = proxyItem(await runDiagnostics(windowsInput(null)))
      expect(item).toMatchObject({ state: 'warn', summary: desktopSummary })
      expect(item?.details).not.toHaveProperty('fix')
    })

    it('says the same on a Mac, where the desktop app and Xingmang share the login environment', async () => {
      const input = { ...windowsInput(null), platform: 'darwin' as const }
      expect(proxyItem(await runDiagnostics(input))).toMatchObject({ state: 'warn', summary: desktopSummary })
    })

    it('keeps the old sentence when only this launch of Xingmang carried the setting', async () => {
      // Windows 上两边都读到了、都没有：是从命令行窗口带进来的，资源管理器打开的桌面端看不见它。
      const item = proxyItem(await runDiagnostics(windowsInput({ user: {}, machine: {} })))
      expect(item?.summary).toBe('电脑中设置了一个代理（本机 7890 端口），但该代理当前未运行。从星芒打开的工具会自动绕开该代理。')
    })

    it('keeps the administrator sentence for a machine-wide setting', async () => {
      const item = proxyItem(await runDiagnostics(windowsInput({ user: {}, machine: { HTTPS_PROXY: 'http://127.0.0.1:7890' } })))
      expect(item?.summary).toContain('该设置作用于整台电脑，需管理员才能修改')
    })

    it('keeps the old sentences when the desktop app is not installed', async () => {
      const item = proxyItem(await runDiagnostics(windowsInput({ user: { HTTPS_PROXY: 'http://127.0.0.1:7890' }, machine: {} }, false)))
      expect(item?.summary).toBe('电脑中设置了一个代理（本机 7890 端口），但该代理当前未运行。从星芒打开的工具会自动绕开该代理；您自行打开的命令行窗口可能仍无法连接。')
    })

    it('leaves Linux alone, which has no Codex desktop app', async () => {
      const input = { ...windowsInput(null), platform: 'linux' as const }
      expect(proxyItem(await runDiagnostics(input))?.summary).toBe('电脑中设置了一个代理（本机 7890 端口），但该代理当前未运行。从星芒打开的工具会自动绕开该代理。')
    })
  })
})

// D35（代理.md PX-4）：照教程写在 ~/.claude/settings.json env 段里的代理，Claude Code 启动时盖过进程环境，
// 星芒打开工具前去掉没开的代理那一步管不到它。只提示、不给按钮。
describe('the Claude Code settings proxy check', () => {
  const summary = 'Claude Code 自身的设置中填写了一个代理，该代理当前未运行，Claude Code 将无法连接。'
  const closedOnly = async () => false
  const openOnly = async () => true

  it('keeps only the proxy variables of the env block, whatever their case', () => {
    expect(claudeSettingsProxyVariables(JSON.stringify({
      env: {
        https_proxy: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:7891',
        NO_PROXY: 'localhost',
        ANTHROPIC_AUTH_TOKEN: 'sk-must-not-travel',
        HTTP_PROXY: 7890,
      },
    }))).toEqual({ https_proxy: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7891' })
    expect(claudeSettingsProxyVariables(JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }))).toEqual({})
    expect(claudeSettingsProxyVariables(JSON.stringify({ env: ['HTTPS_PROXY=http://127.0.0.1:7890'] }))).toEqual({})
    expect(claudeSettingsProxyVariables('[]')).toEqual({})
    expect(() => claudeSettingsProxyVariables('{ env: ')).toThrow()
  })

  it('warns about a proxy that points at a closed local port, without echoing its value', async () => {
    const outcome = await claudeSettingsProxyOutcome(
      JSON.stringify({ env: { HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890', ANTHROPIC_BASE_URL: 'https://xm.solov.cc' } }),
      closedOnly,
    )
    expect(outcome).toEqual({ state: 'warn', summary, details: { HTTPS_PROXY: '本机 7890 端口（没开）' } })
    // The value may carry proxy credentials and is never copied into the report.
    expect(JSON.stringify(outcome)).not.toContain('secret')
    // No button: the setting is the customer's own (D35 without the button).
    expect(outcome.details).not.toHaveProperty('fix')
  })

  it('lists every proxy it found once one of them is closed', async () => {
    const probe = async (target: { port: number }) => target.port === 7891
    const outcome = await claudeSettingsProxyOutcome(
      JSON.stringify({ env: { HTTPS_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7891' } }),
      probe,
    )
    expect(outcome).toEqual({
      state: 'warn',
      summary,
      details: { HTTPS_PROXY: '本机 7890 端口（没开）', ALL_PROXY: '本机 7891 端口（开着）' },
    })
  })

  it('stays out of the list when there is nothing to warn about', async () => {
    const omitted = { state: 'pass', summary: '', omit: true }
    // 没有这份文件、没写代理、代理开着、代理在别的机器上：决定单只给了发现时那一句。
    expect(await claudeSettingsProxyOutcome(null, closedOnly)).toEqual(omitted)
    expect(await claudeSettingsProxyOutcome(JSON.stringify({ env: { NO_PROXY: 'localhost' } }), closedOnly)).toEqual(omitted)
    expect(await claudeSettingsProxyOutcome(JSON.stringify({ env: { HTTPS_PROXY: 'http://127.0.0.1:7890' } }), openOnly)).toEqual(omitted)
    expect(await claudeSettingsProxyOutcome(JSON.stringify({ env: { HTTPS_PROXY: 'http://proxy.corp.example:8080' } }), closedOnly)).toEqual(omitted)
  })

  describe('in the full check', () => {
    function claudeHome(settings?: string): string {
      // macOS 的临时目录在 /var 下，而 /var 是指向 /private/var 的链接，readSafeUtf8File 不读穿过链接的路径。
      const home = fs.realpathSync.native(temporaryHome())
      if (settings !== undefined) {
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
        fs.writeFileSync(path.join(home, '.claude', 'settings.json'), settings)
      }
      return home
    }
    function input(home: string, platform: NodeJS.Platform = 'win32') {
      const log = vi.fn()
      return {
        log,
        // 要读文件，给足时间，免得机器忙时这一项报「检查超时」。
        input: { ...dependencies(home), platform, timeoutMs: 2000, probeLoopbackProxy: async () => false, log },
      }
    }
    const codes = (report: DiagnosticsReport) => report.items.map((item) => item.code)

    it.each(['win32', 'darwin', 'linux'] as const)('adds a yellow row right after the computer proxy settings on %s', async (platform) => {
      const home = claudeHome(JSON.stringify({ env: { HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' } }))
      const report = await runDiagnostics(input(home, platform).input)
      const item = report.items.find((entry) => entry.code === 'CLAUDE_SETTINGS_PROXY')
      expect(item).toMatchObject({
        title: 'Claude Code 自身设置中的代理',
        state: 'warn',
        summary,
        details: { HTTPS_PROXY: '本机 7890 端口（没开）' },
      })
      expect(item?.details).not.toHaveProperty('fix')
      expect(JSON.stringify(item)).not.toContain('secret')
      const order = codes(report)
      expect(order.indexOf('CLAUDE_SETTINGS_PROXY')).toBe(order.indexOf('PROXY_ENVIRONMENT') + 1)
      // 跟「电脑中的代理设置」是两行：电脑里没设代理时那一行照旧是绿的。
      expect(report.items.find((entry) => entry.code === 'PROXY_ENVIRONMENT')?.state).toBe('pass')
    })

    it('reads the settings where Xingmang writes them for Claude Code', async () => {
      const home = claudeHome()
      const elsewhere = fs.realpathSync.native(temporaryHome())
      fs.mkdirSync(path.join(elsewhere, '.claude'), { recursive: true })
      fs.writeFileSync(path.join(elsewhere, '.claude', 'settings.json'), JSON.stringify({ env: { HTTPS_PROXY: 'http://127.0.0.1:7890' } }))
      const { input: checked } = input(home)
      const report = await runDiagnostics({ ...checked, providerRoots: { userHome: elsewhere, codexHome: path.join(elsewhere, '.codex') } })
      expect(codes(report)).toContain('CLAUDE_SETTINGS_PROXY')
      expect(codes(await runDiagnostics(checked))).not.toContain('CLAUDE_SETTINGS_PROXY')
    })

    it('leaves broken settings to the bypass row and only logs why it skipped', async () => {
      const home = claudeHome('{ "env": { "HTTPS_PROXY": "http://127.0.0.1:7890" ')
      const { input: broken, log } = input(home)
      const report = await runDiagnostics(broken)
      expect(codes(report)).not.toContain('CLAUDE_SETTINGS_PROXY')
      expect(report.items.find((entry) => entry.code === 'CLAUDE_BYPASS_PERMISSIONS')?.state).toBe('error')
      expect(log).toHaveBeenCalledWith('info', 'diagnostics.claude-settings-proxy.skipped', expect.any(String), expect.objectContaining({ raw: expect.any(String) }))
    })
  })
})

describe('diagnostics system proxy', () => {
  function item(report: Awaited<ReturnType<typeof runDiagnostics>>, code: string) {
    return report.items.find((entry) => entry.code === code)
  }
  // 两个会话都不真的连星芒（T12）：经系统代理那个回网关错误页，直接连那个回状态接口。
  function wired(input: DiagnosticsDependencies, resolveProxy: string): DiagnosticsDependencies {
    return {
      ...input,
      resolveSystemProxy: async () => resolveProxy,
      fetchThroughSystemProxy: async () => new Response('<html>502</html>', { status: 502, headers: { 'content-type': 'text/html' } }),
      fetchDirect: async () => statusJson(),
      probeLoopbackProxy: async () => true,
    }
  }

  it('moves the system proxy out of the proxy settings row into its own row', async () => {
    const input = wired(dependencies(temporaryHome()), 'PROXY 127.0.0.1:7897')
    input.platform = 'darwin'
    const report = await runDiagnostics(input)
    expect(item(report, 'PROXY_ENVIRONMENT')).toMatchObject({
      state: 'pass',
      summary: '星芒未检测到另行设置的代理。您在终端设置中填写的代理星芒无法检测，从星芒打开的工具将使用该代理。',
    })
    expect(item(report, 'SYSTEM_PROXY_SOFTWARE')).toMatchObject({
      title: '其他代理软件',
      state: 'warn',
      details: { systemProxy: 'blocking', proxyPort: 7897, fix: 'open-proxy-settings' },
    })
    expect(item(report, 'SYSTEM_PROXY_SOFTWARE')?.summary).toContain('已开启其他代理软件（本机 7897 端口），但通过该代理无法连接星芒。')
  })

  it('checks the system proxy on Windows too', async () => {
    const input = wired(dependencies(temporaryHome()), 'PROXY 127.0.0.1:10809')
    input.readProxyScopes = async () => null
    input.probeLoopbackProxy = async () => false
    const report = await runDiagnostics(input)
    expect(item(report, 'PROXY_ENVIRONMENT')).toMatchObject({ state: 'pass', summary: '未另行设置代理' })
    expect(item(report, 'SYSTEM_PROXY_SOFTWARE')).toMatchObject({ state: 'warn', details: { systemProxy: 'dead', proxyPort: 10809 } })
  })

  it('does not count the acceleration proxy as another program', async () => {
    const resolveSystemProxy = vi.fn(async () => 'PROXY 127.0.0.1:7897')
    const input = { ...wired(dependencies(temporaryHome()), 'DIRECT'), resolveSystemProxy, inspectAccelerationActive: async () => true }
    expect(item(await runDiagnostics(input), 'SYSTEM_PROXY_SOFTWARE')).toMatchObject({
      state: 'pass',
      summary: '系统设置中的代理由星芒自身的加速功能设置，并非其他软件',
    })
    expect(resolveSystemProxy).not.toHaveBeenCalled()
  })

  it('leaves the row out when the host does not wire the two sessions', async () => {
    const input = dependencies(temporaryHome())
    input.resolveSystemProxy = async () => 'PROXY 127.0.0.1:7897'
    expect(item(await runDiagnostics(input), 'SYSTEM_PROXY_SOFTWARE')).toBeUndefined()
  })

  it('probes the tool line, which is what Codex and the desktop apps connect to', async () => {
    const seen: string[] = []
    const input = wired(dependencies(temporaryHome()), 'PROXY 127.0.0.1:7897')
    input.fetchThroughSystemProxy = async (url) => {
      seen.push(String(url))
      return statusJson()
    }
    input.toolRoute = { site: requireRelaySite('solov', 'direct') }
    expect(item(await runDiagnostics(input), 'SYSTEM_PROXY_SOFTWARE')).toMatchObject({ state: 'pass', summary: '已开启其他代理软件（本机 7897 端口），星芒可通过该代理连接' })
    expect(seen).toEqual(['https://xm-direct.solov.cc/api/status'])
  })
})

describe('diagnostics DNS', () => {
  function dnsItem(report: Awaited<ReturnType<typeof runDiagnostics>>) {
    return report.items.find((entry) => entry.code === 'RELAY_DNS')
  }

  it('leaves the row out unless both lookups are wired, so tests never query real DNS', async () => {
    const input = dependencies(temporaryHome())
    input.lookupHost = async () => ['104.16.1.1']
    expect(dnsItem(await runDiagnostics(input))).toBeUndefined()
  })

  it('checks both lines of the current account and says when the computer DNS answers wrong', async () => {
    const asked: string[] = []
    const input = dependencies(temporaryHome())
    input.lookupHost = async (host) => {
      asked.push(host)
      return ['203.0.113.9']
    }
    input.lookupHostWithPublicDns = async (host) => host === 'xm.solov.cc' ? ['104.16.1.1'] : ['198.51.100.7']
    const item = dnsItem(await runDiagnostics(input))
    expect(item).toMatchObject({ title: '域名解析服务（DNS）', state: 'fail', details: { line1: 'wrong', line2: 'wrong', fix: 'open-dns-settings' } })
    expect(item?.summary).toContain('本机使用的 DNS 将星芒地址解析错误')
    expect(asked.sort()).toEqual(['xm-direct.solov.cc', 'xm.solov.cc'])
    // 解析出来的地址不进结论和报告（xm 三线路需求 5.1.9）。
    expect(JSON.stringify(item)).not.toContain('203.0.113.9')
  })

  it('checks line 2 against the route status file it last read', async () => {
    const input = dependencies(temporaryHome())
    input.lookupHost = async (host) => host === 'xm.solov.cc' ? ['104.16.1.1'] : ['192.0.2.10']
    input.lookupHostWithPublicDns = async () => { throw new Error('no answer') }
    input.routeStatus = () => ({
      updatedAt: null,
      incident: { line: null, state: 'none', since: null },
      lines: { direct: { target: 'lax', proxied: false, healthy: true, legitIps: ['192.0.2.10'] } },
      hkEnabled: false,
      hkRecommended: false,
    })
    expect(dnsItem(await runDiagnostics(input))).toMatchObject({ state: 'pass', summary: '电脑的 DNS 解析星芒地址正确' })
  })

  it('judges by the tool route and sends a fixed wrong line to the route setting', async () => {
    const input = dependencies(temporaryHome())
    input.lookupHost = async (host) => host === 'xm.solov.cc' ? ['104.16.1.1'] : ['203.0.113.9']
    input.lookupHostWithPublicDns = async (host) => host === 'xm.solov.cc' ? ['104.16.1.1'] : ['198.51.100.7']
    const site = requireRelaySite('solov')
    input.toolRoute = { site, route: { line: 'direct', automatic: false, settled: true, primarySite: site } }
    expect(dnsItem(await runDiagnostics(input))).toMatchObject({
      state: 'warn',
      details: { siteId: 'solov', line1: 'ok', line2: 'wrong', reroute: 'auto' },
    })
    input.toolRoute = { site, route: { line: 'primary', automatic: true, settled: true, primarySite: site } }
    expect(dnsItem(await runDiagnostics(input))).toMatchObject({ state: 'pass', details: { line1: 'ok', line2: 'wrong' } })
  })
})

describe('the diagnostics-*.ts modules split out of diagnostics.ts', () => {
  // 主进程是 CommonJS：diagnostics.ts 值导入这几个文件，它们要是反过来值导入 diagnostics.ts，两边互相 require，
  // 其中一方会拿到半初始化的模块（#1335 第 4 条）。所以它们只许从 diagnostics.ts 拿类型。
  it('only take types from diagnostics.ts so none of them requires it back', () => {
    const diagnosticsModule = path.join(__dirname, 'diagnostics.ts')
    const modules = fs.readdirSync(__dirname)
      .filter((name) => /^diagnostics-.+\.ts$/.test(name) && !name.endsWith('.test.ts') && !name.endsWith('.test-support.ts'))
    expect(modules).toEqual(expect.arrayContaining([
      'diagnostics-context.ts',
      'diagnostics-dns-check.ts',
      'diagnostics-network-checks.ts',
      'diagnostics-override-checks.ts',
      'diagnostics-proxy-software-check.ts',
      'diagnostics-redaction.ts',
      'diagnostics-storage-checks.ts',
      'diagnostics-system-checks.ts',
      'diagnostics-tool-checks.ts',
    ]))
    for (const name of modules) {
      expect({ name, references: valueReferences(path.join(__dirname, name), diagnosticsModule) }).toEqual({ name, references: [] })
    }
  })
})
