import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Home, bootstrapNoticeExpiresAt, cliHooksAutoRepairedText, formatHomeWeekTooltip, homeMoneyNotice, homeToolGridClass, homeToolRequest, homeWalletEmpty, homeWeekTooltipEdge, hookRepairsToAnnounce, lowBalanceText, parseAnnouncedHookRepairs, pickFirstRunTool, recentResumeOffered, spotlightDisabled, type HomeProps } from './Home'
import { presentTools, type ToolboxSnapshot } from './model'
import { describeConnection, type ConnectionContext } from './tool-connection'
import { beginLaunchEvidence, launchEvidenceFor } from './launch-evidence'
import type { ProviderConfigSummary, ProviderId } from '../../../../electron/ipc-contract'
import type { ToolboxPartitionFailure, ToolsApi } from './api'
import type { ToolJob } from './useToolbox'
import { networkFailureMessages } from '../../../../electron/network-failure'
import { configurationFailureMessages, type AccountBootstrapResult } from './account-bootstrap'
import { buildBalanceRunway } from '../app/balance-runway'

const cliStatus: Record<string, unknown> = {
  installed: true, version: '1.2.3', path: 'C:\\fixture\\bin', installDirectory: 'C:\\fixture',
  latestVersion: '1.2.3', updateAvailable: false,
  uninstall: { available: true, reason: null, manualCommand: null },
}
const providerConfig = {
  exists: true, hasApiKey: true, matchesRelay: true, configurationOwnership: 'account',
  baseUrl: 'https://xm.solov.cc/v1', actualBaseUrl: 'https://xm.solov.cc/v1', model: 'fixture-model',
  apiKeyPreview: 'sk-***', dataDirectory: 'C:\\fixture', dataDirectoryExists: true, files: [], updatedAt: null,
}
const runtime = { installed: true, version: '22.0.0', detectionFailed: false }

function snapshot(clis: Record<string, unknown>): ToolboxSnapshot {
  return {
    config: { providers: { claude: providerConfig, codex: providerConfig, grok: providerConfig, gemini: providerConfig } },
    platform: { codexDesktop: { launch: false } },
    system: {
      checkedAt: '2026-09-18T00:00:00.000Z',
      runtime: { node: runtime, npm: runtime, python: runtime },
      clis, desktopApps: { codex: { ...cliStatus, appVersion: '1.0.0' } },
    },
  } as unknown as ToolboxSnapshot
}

function render(
  jobs: Record<string, ToolJob>,
  clis = { claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus },
  overrides: Partial<HomeProps> = {},
): string {
  const noop = () => undefined
  const props: HomeProps = {
    api: {} as ToolsApi, snapshot: snapshot(clis), loading: false, error: '', account: null,
    balance: null, jobs, externalClients: [], externalLoading: false, externalError: '',
    onScan: noop, onInstall: noop, onCancelInstall: noop, onLaunch: noop, onConfigure: noop, onConfigureExternal: noop,
    onInstallExternal: noop, onLaunchExternal: noop, onCodexModels: noop, onUninstall: noop,
    onRuntime: noop, onNavigate: noop, onGuide: noop,
    ...overrides,
  }
  return renderToStaticMarkup(<Home {...props} />)
}

/** 某个工具的配置里还没有 Key：没有别的说法时，首页那张卡片说「已安装，尚未关联当前账号」。 */
function keylessSnapshot(provider: ProviderId): ToolboxSnapshot {
  const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
  const blank = { ...providerConfig, exists: false, hasApiKey: false, matchesRelay: false, actualBaseUrl: '' }
  return { ...base, config: { ...base.config, providers: { ...base.config.providers, [provider]: blank } } } as unknown as ToolboxSnapshot
}

const configFailure: ToolboxPartitionFailure[] = [{ partition: 'config', message: '~/.codex/config.toml 解析失败' }]

/** 配置那一块单独读失败时的降级快照：工具状态照旧，配置全部落到未配置。 */
function unreadableConfig(): ToolboxSnapshot {
  const blank = {
    exists: false, hasApiKey: false, matchesRelay: false, baseUrl: '', actualBaseUrl: '', model: '',
    apiKeyPreview: null, dataDirectory: '', dataDirectoryExists: false, files: [], updatedAt: null,
  }
  return {
    ...snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus }),
    config: { workspace: '', providers: { claude: blank, codex: blank, grok: blank, gemini: blank } },
  } as unknown as ToolboxSnapshot
}

describe('renderer-v2 home install progress', () => {
  it('shows the phase text the main process sends instead of leaving the row on its version line', () => {
    const label = '正在从 npm 官方源解析完整依赖图并校验 SHA-512 完整性'
    const markup = render({ claude: { label, percent: undefined, log: [label] } })
    expect(markup).toContain(label)
  })

  it('renders the reported download percentage on the installing row', () => {
    const markup = render({ grok: { label: 'Grok CLI 下载 45%（4 / 9 MiB）', percent: 45, log: [] } })
    expect(markup).toContain('aria-valuenow="45"')
    // v4 卡片：进度条右边只写百分比，正在做什么写在卡片中间那行。
    expect(markup).toContain('<span>45%</span>')
    expect(markup).toContain('Grok CLI 下载 45%（4 / 9 MiB）')
  })

  it('keeps the version line when nothing is running', () => {
    const markup = render({})
    expect(markup).toContain('v1.2.3')
    expect(markup).not.toContain('aria-valuenow')
  })

  it('states why a probe failed instead of only saying 检测失败', () => {
    const markup = render({}, {
      claude: { ...cliStatus, detectionFailed: true, detectionError: '命令入口无法安全执行' },
      codex: cliStatus, grok: cliStatus, gemini: cliStatus,
    })
    expect(markup).toContain('命令入口无法安全执行')
  })
})

describe('renderer-v2 home partial read failures (R-S8)', () => {
  it('still lists every tool when only the configuration partition failed', () => {
    const markup = render({}, undefined, { snapshot: unreadableConfig(), failures: configFailure })
    for (const tool of ['claude', 'codex', 'grok']) {
      expect(markup).toContain(`data-testid="tool-row-${tool}"`)
    }
    expect(markup).toContain('data-testid="home-rescan"')
  })

  it('names the failing partition and its reason instead of leaving the page blank', () => {
    const markup = render({}, undefined, { snapshot: unreadableConfig(), failures: configFailure })
    expect(markup).toContain('data-testid="home-config-failure"')
    expect(markup).toContain('~/.codex/config.toml 解析失败')
  })

  it('marks the connection column unknown rather than claiming the key is missing', () => {
    const markup = render({}, undefined, { snapshot: unreadableConfig(), failures: configFailure })
    expect(markup).toContain('>配置未获取<')
    expect(markup).not.toContain('已安装，尚未关联当前账号')
    expect(markup).toContain('重新配置')
  })

  it('keeps the untouched partitions rendering exactly as before', () => {
    const markup = render({}, undefined, { snapshot: unreadableConfig(), failures: configFailure })
    // 版本行来自 system 那一块，配置读失败不该把它一起抹掉。
    expect(markup).toContain('v1.2.3')
    // 配置读不到不是「还没开始用」，不该退回四步引导卡。
    expect(markup).not.toContain('data-testid="home-setup"')
  })

  it('leaves the healthy read untouched', () => {
    const markup = render({})
    expect(markup).not.toContain('data-testid="home-config-failure"')
    expect(markup).not.toContain('配置暂未读到')
    expect(markup).not.toContain('>配置未获取<')
  })
})

describe('renderer-v2 home tool line status', () => {
  it('shows nothing about the tool line while it is fine', () => {
    const markup = render({})
    expect(markup).not.toContain('home-route-')
  })

  it('shows a quiet line while the server is switching and the outage with a rescan button', () => {
    const markup = render({}, undefined, { toolRouteStatus: { serverSwitching: true, outage: { id: Date.now(), reason: 'reset', appReachable: true } } })
    expect(markup).toContain('data-testid="home-route-server-switching"')
    expect(markup).toContain('服务端正在切换线路，请稍候几分钟')
    expect(markup).toMatch(/data-testid="home-route-outage"[^>]*>.*管理工具已连上星芒，AI 工具线路暂时连不上。.*重新检测/)
  })

  it('says once that the Cloudflare line is in use after a hijack', () => {
    const markup = render({}, undefined, { toolRouteStatus: { hijack: { id: Date.now() } } })
    expect(markup).toContain('data-testid="home-route-hijack"')
    expect(markup).toContain('已自动改用线路1，不影响使用。')
  })
})

describe('renderer-v2 home install cancellation', () => {
  it('offers 取消 on the row whose install can still be stopped', () => {
    const markup = render({ claude: { label: '正在安装', log: [], cancellable: true } })
    expect(markup).toContain('data-testid="tool-claude-cancel"')
    expect(markup).toContain('取消')
  })

  it('reports that the cancel request is still being handled', () => {
    const markup = render({ claude: { label: '正在安装', log: [], cancellable: true, cancelling: true } })
    expect(markup).toContain('data-testid="tool-claude-cancel"')
    expect(markup).toContain('正在停止')
  })

  it('leaves an install that cannot be cancelled without the button', () => {
    const markup = render({ claude: { label: '正在安装', log: [] } })
    expect(markup).not.toContain('data-testid="tool-claude-cancel"')
  })

  it('does not offer 取消 on a row that is idle', () => {
    const markup = render({})
    expect(markup).not.toContain('data-testid="tool-claude-cancel"')
  })

  it('shows a running account switch on the row and hides its menu so it cannot be clicked twice', () => {
    const markup = render({ 'switch:claude': { label: '正在切回官方账号', log: [] } })
    expect(markup).toContain('正在切回官方账号…')
    expect(markup).not.toContain('aria-label="Claude Code 更多操作"')
    expect(markup).toContain('aria-label="Codex CLI 更多操作"')
    expect(markup).not.toContain('data-testid="tool-claude-cancel"')
    expect(markup).not.toContain('安装中')
  })

  it('keeps 取消 off the launch job, which is not an install', () => {
    const markup = render({ 'launch:claude': { label: '正在打开工具', log: [], cancellable: true } })
    expect(markup).not.toContain('data-testid="tool-claude-cancel"')
  })

  const claudeDesktop = {
    tool: 'claudeDesktop', installed: false, version: null, path: null, installDirectory: null, running: false,
    installSupported: true, launchSupported: false, detectionError: null, installHint: null,
  } as unknown as HomeProps['externalClients'][number]

  it('lets Claude Desktop switch between the current account and the customer\'s own Claude account from its source chip', () => {
    const noop = () => undefined
    // 只截 Claude Desktop 那一行：整页搜会被 Claude Code 那一行的来源牌顶掉。
    function desktopRow(markup: string): string {
      const start = markup.indexOf('data-testid="tool-row-claudeDesktop"')
      const next = markup.indexOf('data-testid="tool-row-', start + 1)
      expect(start, '没有渲染出 Claude Desktop 那一行').toBeGreaterThan(-1)
      return markup.slice(start, next < 0 ? undefined : next)
    }
    const connected = { ...claudeDesktop, installed: true, version: '2.42304.0', launchSupported: true, configured: true, configurationReady: true,
      model: 'claude-opus-5-5', configurationSource: 'xingmang', configurationError: null } as typeof claudeDesktop
    const official = { ...connected, configured: false, configurationReady: false, configurationSource: 'other', officialAccount: true } as typeof claudeDesktop
    const switchable = desktopRow(render({}, undefined, { externalClients: [connected], onSwitchExternalSource: noop }))
    expect(switchable).toContain('正在使用当前账号，点击切换')
    expect(switchable).not.toContain('v2-source-chip is-static')
    // 没接这个回调的宿主照旧是不可点的来源牌。
    expect(desktopRow(render({}, undefined, { externalClients: [connected] }))).toContain('v2-source-chip is-static')

    const onOfficial = desktopRow(render({}, undefined, { externalClients: [official], onSwitchExternalSource: noop }))
    expect(onOfficial).toContain('正在使用官方账号，点击切换')
    expect(onOfficial).toContain('Claude 账号 · v2.42304.0')
    expect(onOfficial).not.toContain('待连接')
    expect(onOfficial).not.toContain('确认连接')
    // 切换进行中：来源牌收起，「打开」点不动，那一行写正在做什么。
    const switching = desktopRow(render({ 'switch:claudeDesktop': { label: '正在改用当前账号', log: [], cancellable: false } }, undefined, { externalClients: [official], onSwitchExternalSource: noop }))
    expect(switching).toContain('正在改用当前账号')
    expect(switching).not.toContain('点击切换')
  })

  // #1085：外接客户端那一行只看自己那家的打开；命令行工具那几张卡也不因外接客户端在打开而变灰。
  it('keeps desktop client buttons usable while a command-line tool is opening, and the other way round', () => {
    const connected = { ...claudeDesktop, installed: true, version: '2.42304.0', launchSupported: true, configured: true, configurationReady: true,
      model: 'claude-opus-5-5', configurationSource: 'xingmang', configurationError: null } as typeof claudeDesktop
    function buttonTag(markup: string, testId: string): string {
      const tag = new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(markup)?.[0]
      expect(tag, `没有渲染出 ${testId}`).toBeDefined()
      return tag ?? ''
    }
    const cliOpening = render({ 'launch:codex': { label: '正在打开工具', log: [] } }, undefined, { externalClients: [connected] })
    expect(buttonTag(cliOpening, 'tool-claudeDesktop-primary')).not.toContain('disabled')
    expect(cliOpening).toContain('aria-label="Claude Desktop 更多操作"')
    // 命令行工具照旧一次只开一个。
    expect(buttonTag(cliOpening, 'tool-claude-primary')).toContain('disabled')

    const clientOpening = render({ 'launch:claudeDesktop': { label: '正在打开客户端', log: [] } }, undefined, { externalClients: [connected] })
    expect(buttonTag(clientOpening, 'tool-claudeDesktop-primary')).toContain('aria-busy="true"')
    expect(buttonTag(clientOpening, 'tool-claude-primary')).not.toContain('disabled')
  })

  // yoyo 2026-12-04：一个工具在打开（以前还会在主进程里干等别的安装），别的工具的「安装」也跟着灰掉。
  it('keeps 安装 clickable on a missing command-line tool while another tool is opening, and still holds the other 打开', () => {
    function buttonTag(markup: string, testId: string): string {
      const tag = new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(markup)?.[0]
      expect(tag, `没有渲染出 ${testId}`).toBeDefined()
      return tag ?? ''
    }
    const missing = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: missing, gemini: cliStatus })
    const platform = { ...base.platform, cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' } }
    const markup = render({ 'launch:codex': { label: '正在打开工具', log: [] } }, undefined, { snapshot: { ...base, platform } as ToolboxSnapshot })
    expect(markup).toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*安装/)
    expect(buttonTag(markup, 'tool-grok-primary')).not.toContain('disabled')
    // 「打开」照旧一次只放一个。
    expect(buttonTag(markup, 'tool-claude-primary')).toContain('disabled')
  })

  it('offers 取消 on a desktop client row while its install can still be stopped', () => {
    const noop = () => undefined
    const markup = render({ claudeDesktop: { label: '正在从 Claude 官网下载离线安装包（42%）', log: [], cancellable: true } }, undefined, {
      externalClients: [claudeDesktop], onCancelInstallExternal: noop,
    })
    expect(markup).toContain('data-testid="tool-claudeDesktop-cancel"')
    const cancelling = render({ claudeDesktop: { label: '正在安装', log: [], cancellable: true, cancelling: true } }, undefined, {
      externalClients: [claudeDesktop], onCancelInstallExternal: noop,
    })
    expect(cancelling).toContain('正在停止')
  })

  it('leaves the desktop client row without 取消 when the host gives no cancel channel or the client is idle', () => {
    const job = { claudeDesktop: { label: '正在安装', log: [], cancellable: true } }
    expect(render(job, undefined, { externalClients: [claudeDesktop] })).not.toContain('data-testid="tool-claudeDesktop-cancel"')
    expect(render({}, undefined, { externalClients: [claudeDesktop], onCancelInstallExternal: () => undefined })).not.toContain('data-testid="tool-claudeDesktop-cancel"')
    expect(render({ 'launch:claudeDesktop': { label: '正在打开客户端', log: [], cancellable: true } }, undefined, {
      externalClients: [claudeDesktop], onCancelInstallExternal: () => undefined,
    })).not.toContain('data-testid="tool-claudeDesktop-cancel"')
  })
})

describe('renderer-v2 home first-run suggestion', () => {
  const allTools = { claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus }
  const noRecords = new Set<ProviderId>()
  function installedTools(clis: Record<string, unknown> = allTools, from = snapshot(clis)) {
    return presentTools(from, null).filter((tool) => tool.status.installed)
  }

  // 记录还没读回来就先给卡，读完发现早就用过又收走，老用户会看到它一闪而过。
  it('waits for the records before offering the card', () => {
    expect(pickFirstRunTool(installedTools(), {}, [], null)).toBeUndefined()
    expect(render({})).not.toContain('data-testid="home-first-run"')
  })

  it('offers the first command once a tool is installed and connected', () => {
    expect(pickFirstRunTool(installedTools(), {}, [], noRecords)?.id).toBe('claude')
  })

  it('moves on to the next tool once its card has been closed', () => {
    expect(pickFirstRunTool(installedTools(), {}, ['claude'], noRecords)?.id).toBe('codex')
  })

  it('stays gone once every tool has been closed', () => {
    expect(pickFirstRunTool(installedTools(), {}, ['claude', 'codex', 'grok'], noRecords)).toBeUndefined()
  })

  // 还没配 Key 时第一条命令敲下去只会报错，那不是「推荐功能」。
  it('waits until the tool is actually connected', () => {
    expect(pickFirstRunTool(installedTools(allTools, unreadableConfig()), {}, [], noRecords)).toBeUndefined()
  })

  it('keeps the card off a tool that is still installing', () => {
    expect(pickFirstRunTool(installedTools(), { claude: { label: '正在安装', log: [] } as unknown as ToolJob }, [], noRecords)?.id).toBe('codex')
  })

  // 「最近」里已经有它的记录，说明早就用起来了。
  it('skips a tool that already shows up in the records', () => {
    expect(pickFirstRunTool(installedTools(), {}, [], new Set<ProviderId>(['claude', 'codex']))?.id).toBe('grok')
  })
})

// 「最近」卡在静态渲染里还没读到记录，按钮本身由 app-check.mjs 的浏览器用例盯着；这里只盯判断。
describe('renderer-v2 home recent resume for tools that are not installed (第四十一批 A)', () => {
  const allTools = { claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus }
  const missing = { ...cliStatus, installed: false, version: null, path: null }

  it('offers it for an installed tool', () => {
    expect(recentResumeOffered(presentTools(snapshot(allTools), null), 'claude')).toBe(true)
  })

  // 点下去走的是同一个「打开」，只会弹「工具尚未安装，请先完成准备。」。
  it('drops it for a tool that is not installed', () => {
    expect(recentResumeOffered(presentTools(snapshot({ ...allTools, claude: missing }), null), 'claude')).toBe(false)
  })

  // 只装了 Codex 桌面端：记录在 Codex 名下，接着聊开的却是 Codex CLI。
  it('looks at Codex CLI rather than the desktop app for a Codex record', () => {
    const desktopOnly = { ...snapshot({ ...allTools, codex: missing }), platform: { codexDesktop: { launch: true } } } as unknown as ToolboxSnapshot
    const tools = presentTools(desktopOnly, null)
    expect(tools.find((tool) => tool.id === 'codexDesktop')?.status.installed).toBe(true)
    expect(recentResumeOffered(tools, 'codex')).toBe(false)
  })

  // 检测失败不当没装（A4）：按钮照旧给，点了说检测失败的原因。
  it('keeps it when detection failed instead of calling the tool missing', () => {
    const failed = { ...missing, detectionFailed: true, detectionError: 'npm 查询超时' }
    expect(recentResumeOffered(presentTools(snapshot({ ...allTools, claude: failed }), null), 'claude')).toBe(true)
  })

  // 检测结果还没回来：照旧摆着、灰着等，回来是没装的再收走。
  it('keeps it while the scan has not come back yet', () => {
    expect(recentResumeOffered([], 'claude')).toBe(true)
  })

  // Gemini CLI 已下线（yoyo 2026-10-14）：装着也不再替它打开，它的旧记录不给「继续对话」。
  it('never offers it for the retired Gemini CLI, installed or not', () => {
    expect(recentResumeOffered(presentTools(snapshot(allTools), null), 'gemini')).toBe(false)
    expect(recentResumeOffered([], 'gemini')).toBe(false)
  })
})

describe('renderer-v2 home without the retired Gemini CLI', () => {
  // 主进程的快照仍按 ProviderId 全集带着 Gemini CLI（装着、配好了），首页一个字都不提它。
  it('draws no row, button or name for it even when the main process still reports it installed', () => {
    const markup = render({})
    expect(markup).not.toContain('tool-row-gemini')
    expect(markup).not.toContain('tool-gemini-')
    expect(markup).not.toContain('Gemini')
  })
})

// 打开过的目录来自会话记录，只有读到记录之后才有下拉（N7）。静态渲染里
// 那次读取还没发生，正好是「这个工具从来没打开过」应该走的那条路。
describe('renderer-v2 home launch button without a remembered directory (N7)', () => {
  it('keeps the plain 打开 button so the directory picker still opens', () => {
    const markup = render({})
    expect(markup).toContain('data-testid="tool-claude-primary"')
    expect(markup).toContain('>打开<')
  })

  it('offers no directory dropdown at all', () => {
    const markup = render({})
    expect(markup).not.toContain('data-testid="tool-claude-workspaces"')
    expect(markup).not.toContain('data-testid="tool-claude-launch"')
    expect(markup).not.toContain('选择其他目录')
  })
})

// 这个工具还没有会话记录时，用上次在本软件里选过的文件夹，几个工具只问一次。
describe('renderer-v2 home launch button with a folder picked earlier', () => {
  function withRemembered(rememberedWorkspace: string): string {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    return render({}, undefined, { snapshot: { ...base, config: { ...base.config, rememberedWorkspace } } as ToolboxSnapshot })
  }

  // v4 卡片上只写「打开」，文件夹写在悬停说明里；顶部大卡那行小字也带着它。
  it('opens that folder without asking again and names it on hover', () => {
    const markup = withRemembered('D:\\projects\\my-project')
    expect(markup).toMatch(/data-testid="tool-claude-primary"[^>]*>(?:<[^>]+>)*打开</)
    expect(markup).toMatch(/title="在 D:\\projects\\my-project 打开"[^>]*data-testid="tool-claude-primary"/)
    expect(markup).toContain('title="在 D:\\projects\\my-project 打开"')
  })

  // 换文件夹、开新文件夹挪进了卡片的「…」，顶部大卡另有一颗「选择其他文件夹…」。
  it('keeps a way to pick another folder or start a new one', () => {
    const markup = withRemembered('D:\\projects\\my-project')
    expect(markup).toContain('data-testid="home-hero-pick-folder"')
    expect(markup).toContain('选择其他文件夹…')
    expect(markup).toContain('aria-label="Claude Code 更多操作"')
  })
})

// 第三十一批 A：开机先摆的是上次的检测结果（cachedAt），真结果还在路上。这时只放开
// 「打开」这一类：点下去配置现读、工具由主进程现找；别的按钮照旧等真结果。
describe('renderer-v2 home before the startup scan finishes', () => {
  const account = { userId: 17, username: 'fixture-user', group: 'default', role: 1, quota: 6_200_000, usedQuota: 0 } as HomeProps['account']
  function cached(base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })): ToolboxSnapshot {
    return { ...base, system: { ...base.system, cachedAt: '2026-09-21T10:00:00.000Z' } } as ToolboxSnapshot
  }
  /** 带这个 testid 的那颗按钮（或这个 testid 下面的第一颗）的开始标签。 */
  function buttonTag(markup: string, testId: string): string {
    const index = markup.indexOf(`data-testid="${testId}"`)
    expect(index, `没有渲染出 ${testId}`).toBeGreaterThan(-1)
    const opening = markup.lastIndexOf('<', index)
    const start = markup.startsWith('<button', opening) ? opening : markup.indexOf('<button', index)
    return markup.slice(start, markup.indexOf('>', start) + 1)
  }
  function disabled(markup: string, testId: string): boolean {
    return buttonTag(markup, testId).includes(' disabled=""')
  }
  function whileChecking(overrides: Partial<HomeProps> = {}): string {
    return render({}, undefined, { snapshot: cached(), loading: true, ...overrides })
  }

  it('opens a connected tool from the last saved scan', () => {
    const markup = whileChecking()
    expect(markup).toContain('data-testid="home-cached-scan"')
    expect(markup).toMatch(/data-testid="tool-claude-primary"[^>]*>(?:<[^>]+>)*打开/)
    expect(disabled(markup, 'tool-claude-primary')).toBe(false)
    expect(disabled(markup, 'tool-codex-primary')).toBe(false)
  })

  it('keeps every button waiting during an ordinary rescan', () => {
    const markup = render({}, undefined, { loading: true })
    expect(disabled(markup, 'tool-claude-primary')).toBe(true)
    expect(disabled(markup, 'tool-codex-primary')).toBe(true)
  })

  it('keeps install, retry and connect waiting for the real result', () => {
    const missing = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
    const failed = { ...cliStatus, detectionFailed: true, detectionError: '命令入口无法安全执行' }
    const base = snapshot({ claude: cliStatus, codex: failed, grok: missing, gemini: cliStatus })
    const platform = { ...base.platform, cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' } }
    const markup = render({}, undefined, { snapshot: cached({ ...base, platform } as ToolboxSnapshot), loading: true })
    expect(markup).toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*安装/)
    expect(disabled(markup, 'tool-grok-primary')).toBe(true)
    expect(markup).toMatch(/data-testid="tool-codex-primary"[^>]*>(?:<[^>]+>)*重新检测/)
    expect(disabled(markup, 'tool-codex-primary')).toBe(true)
    expect(disabled(markup, 'tool-claude-primary')).toBe(false)
    // 配置里没写 Key 的 Grok CLI 算没连上：「确认连接」照旧等。
    const keyless = keylessSnapshot('grok')
    const connecting = render({}, undefined, { snapshot: cached({ ...keyless, platform } as ToolboxSnapshot), loading: true })
    expect(connecting).toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*确认连接/)
    expect(disabled(connecting, 'tool-grok-primary')).toBe(true)
    expect(disabled(connecting, 'tool-claude-primary')).toBe(false)
  })

  it('keeps 重新配置 waiting when the configuration could not be read', () => {
    const markup = render({}, undefined, { snapshot: cached(unreadableConfig()), loading: true, failures: configFailure })
    expect(markup).toMatch(/data-testid="tool-claude-primary"[^>]*>(?:<[^>]+>)*重新配置/)
    expect(disabled(markup, 'tool-claude-primary')).toBe(true)
  })

  it('lets the folder picker open next to an enabled 打开', () => {
    const base = cached()
    const markup = whileChecking({ snapshot: { ...base, config: { ...base.config, rememberedWorkspace: 'D:\\projects\\my-project' } } as ToolboxSnapshot })
    expect(disabled(markup, 'tool-claude-primary')).toBe(false)
    expect(disabled(markup, 'home-hero-pick-folder')).toBe(false)
  })

  it('keeps 打开 waiting while another tool is being opened', () => {
    const markup = whileChecking({ jobs: { 'launch:codex': { label: '正在打开', log: [] } } })
    expect(disabled(markup, 'tool-claude-primary')).toBe(true)
  })

  it('waits while the saved login is still being restored', () => {
    expect(disabled(whileChecking({ accountRestoring: true }), 'tool-claude-primary')).toBe(true)
  })

  it('waits while the account key sync has not said which tools change their key', () => {
    expect(disabled(whileChecking({ account }), 'tool-claude-primary')).toBe(true)
    const syncing = { phase: 'syncing' as const, label: '正在同步账号专属密钥', percent: 15, scope: 'scope' }
    expect(disabled(whileChecking({ account, bootstrap: syncing }), 'tool-claude-primary')).toBe(true)
  })

  it('waits only on the tool whose account key changes this startup', () => {
    const bootstrap = { phase: 'inspecting' as const, label: '正在检查已安装工具和连接来源', percent: 40, scope: 'scope', connectedKeyChanges: ['claude' as const] }
    const markup = whileChecking({ account, bootstrap })
    expect(disabled(markup, 'tool-claude-primary')).toBe(true)
    expect(disabled(markup, 'tool-codex-primary')).toBe(false)
  })

  it.each(['configuring', 'verifying'] as const)('keeps only the changing tool and its workspace menu waiting after the scan while %s', (phase) => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const current = { ...base, config: { ...base.config, rememberedWorkspace: 'D:\\projects\\my-project' } }
    const bootstrap = { phase, label: '正在更新连接', percent: 65, scope: 'scope', connectedKeyChanges: ['claude' as const] }
    const markup = render({}, undefined, { snapshot: current, loading: false, account, bootstrap })
    expect(disabled(markup, 'tool-claude-primary')).toBe(true)
    expect(disabled(markup, 'home-hero-pick-folder')).toBe(true)
    expect(disabled(markup, 'tool-codex-primary')).toBe(false)
  })

  // 停在等账号那一轮的那次「打开」只占自己那张卡（0.2.22 打磨 B4），别的工具不陪它等；
  // 正常在开的那次照旧把别人按住。
  it('lets the other tools open while one launch waits on the account round after the scan', () => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const bootstrap = { phase: 'configuring' as const, label: '正在更新连接', percent: 65, scope: 'scope', connectedKeyChanges: ['claude' as const] }
    const waiting = render({ 'launch:claude': { label: '正在打开工具', log: [] } }, undefined, { snapshot: base, loading: false, account, bootstrap })
    expect(disabled(waiting, 'tool-claude-primary')).toBe(true)
    expect(disabled(waiting, 'tool-codex-primary')).toBe(false)
    expect(disabled(waiting, 'tool-grok-primary')).toBe(false)
    const opening = render({ 'launch:codex': { label: '正在打开工具', log: [] } }, undefined, { snapshot: base, loading: false, account, bootstrap })
    expect(disabled(opening, 'tool-grok-primary')).toBe(true)
  })

  it.each(['official', 'manual'] as const)('keeps an existing %s connection openable during another account sync after the scan', (source) => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const current = { ...base, config: { ...base.config, rememberedWorkspace: 'D:\\projects\\my-project', providers: {
      ...base.config.providers,
      claude: { ...base.config.providers.claude, ...(source === 'official'
        ? { hasApiKey: false, matchesRelay: false, actualBaseUrl: '' }
        : { configurationOwnership: 'manual' as const }) },
    } } }
    const bootstrap = { phase: 'syncing' as const, label: '正在同步账号专属密钥', percent: 15, scope: 'scope' }
    const markup = render({}, undefined, { snapshot: current, loading: false, account, bootstrap })
    expect(disabled(markup, 'tool-claude-primary')).toBe(false)
    expect(disabled(markup, 'home-hero-pick-folder')).toBe(false)
  })

  it.each([
    ['after switching saved accounts', { account }],
    ['while a startup restore keeps retrying', { accountRestoring: true }],
  ] as const)('keeps account tools openable after the scan with no key sync running %s', (_case, state) => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const current = { ...base, config: { ...base.config, rememberedWorkspace: 'D:\\projects\\my-project' } }
    const markup = render({}, undefined, { snapshot: current, loading: false, bootstrap: null, ...state })
    expect(disabled(markup, 'tool-claude-primary')).toBe(false)
    expect(disabled(markup, 'home-hero-pick-folder')).toBe(false)
  })

  it('releases the migrated tool and its workspace menu after verification finishes', () => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const current = { ...base, config: { ...base.config, rememberedWorkspace: 'D:\\projects\\my-project' } }
    const bootstrap = {
      phase: 'verifying' as const, label: '连接已更新', percent: 100, scope: 'scope', connectedKeyChanges: ['claude' as const],
      result: { readyKeys: [], configured: ['claude' as const], failed: [], skipped: [], warnings: [], networkBlocked: false },
    }
    const markup = render({}, undefined, { snapshot: current, loading: false, account, bootstrap })
    expect(disabled(markup, 'tool-claude-primary')).toBe(false)
    expect(disabled(markup, 'home-hero-pick-folder')).toBe(false)
  })

  it('opens once the account key round has finished', () => {
    const bootstrap = {
      phase: 'verifying' as const, label: 'Key 已写入，正在刷新工具状态', percent: 100, scope: 'scope',
      result: { readyKeys: [], configured: [], failed: [], skipped: [], warnings: [], networkBlocked: false },
    }
    expect(disabled(whileChecking({ account, bootstrap }), 'tool-claude-primary')).toBe(false)
  })
})

// 官方安装器/其他来源装的 CLI：如实标源，且不给 npm 更新按钮，改用被动提示。
// 官方安装器装的 Claude Code 例外：星芒卸得掉，按钮照给，点了先问再改用星芒安装。
describe('renderer-v2 home native install source', () => {
  const nativeClaude = { ...cliStatus, installSource: 'native', updateAvailable: true, latestVersion: '9.9.9' }
  const npmClaude = { ...cliStatus, installSource: 'npm', updateAvailable: true, latestVersion: '9.9.9' }
  const nativeCodex = { ...nativeClaude, uninstall: { available: false, reason: '请用它原来的方式卸载', manualCommand: null } }

  it('replaces the npm update link with a passive hint for a native install the app cannot uninstall', () => {
    const markup = render({}, { claude: cliStatus, codex: nativeCodex, grok: cliStatus, gemini: cliStatus })
    expect(markup).toContain('data-testid="tool-codex-external-managed"')
    expect(markup).toContain('该版本由官方安装器管理，请用它自己的方式更新')
    // 那条 external-managed 提示顶掉了 npm 更新链接。
    expect(markup).not.toContain('data-testid="tool-codex-update"')
    expect(markup).not.toContain('可更新到')
  })

  it('keeps the passive hint for a Claude Code installed some other way', () => {
    const markup = render({}, { claude: { ...nativeClaude, installSource: 'path' }, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    expect(markup).toContain('data-testid="tool-claude-external-managed"')
    expect(markup).toContain('此版本并非由星芒安装，如需更新请使用原安装方式')
    expect(markup).not.toContain('data-testid="tool-claude-update"')
    expect(markup).not.toContain('可更新到')
  })

  it('gives the official-installer Claude Code the same update link instead of the hint', () => {
    const markup = render({}, { claude: nativeClaude, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    expect(markup).toContain('data-testid="tool-claude-update"')
    expect(markup).toContain('可更新到 v9.9.9')
    expect(markup).not.toContain('data-testid="tool-claude-external-managed"')
    expect(markup).not.toContain('该版本由官方安装器管理')
  })

  it('offers a known-problem official-installer Claude Code the recommended version', () => {
    const blockedReason = '该版本每次提问均会失败，请更换为推荐版本'
    const markup = render({}, { claude: { ...nativeClaude, version: '2.1.276', latestVersion: '2.1.288',
      versionAdvice: { recommendedVersion: '2.1.277', blockedReason, onRecommended: false, pinned: true, rollbackAvailable: true, recommendedIsNewer: true } },
    codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    expect(markup).toContain('data-testid="tool-claude-rollback"')
    expect(markup).toContain('v2.1.276 有已知问题，更新到 v2.1.277')
    expect(markup).toContain(`title="${blockedReason}"`)
    expect(markup).not.toContain('data-testid="tool-claude-external-managed"')
  })

  it('still offers the npm update link for an npm install', () => {
    const markup = render({}, { claude: npmClaude, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    expect(markup).toContain('data-testid="tool-claude-update"')
    expect(markup).toContain('可更新到 v9.9.9')
    expect(markup).not.toContain('data-testid="tool-claude-external-managed"')
  })
})

// Mac 验收 R1：Mac 上找到的 Codex / Grok 星芒认不出来路，也不替它跑。卡上以前照样一颗「打开」，
// 点了只说没打开成；现在写明为什么，主按钮换成「使用星芒安装」，点了走安装。
describe('renderer-v2 home unrecognised Mac install', () => {
  const unrecognizedCodex = { ...cliStatus, version: null, installSource: 'path', unrecognizedInstall: true,
    uninstall: { available: false, reason: '请用它原来的方式卸载', manualCommand: null } }
  const unrecognizedGrok = { ...cliStatus, version: null, unrecognizedInstall: true }

  it('offers the app install instead of opening an unrecognised Codex and says why', () => {
    const markup = render({}, { claude: cliStatus, codex: unrecognizedCodex, grok: cliStatus, gemini: cliStatus })
    expect(markup).toMatch(/data-testid="tool-codex-primary"[^>]*>(?:<[^>]+>)*使用星芒安装</)
    expect(markup).toContain('非星芒安装，无法在星芒中打开')
    // 「要更新请用它原来的安装方式」那句在这里不对：客户该做的是点旁边那颗按钮。
    expect(markup).not.toContain('data-testid="tool-codex-external-managed"')
    // 跑不起来的那份不给切账号的来源牌，地方让给那颗按钮（卡上放不下两样）。
    expect(markup).not.toContain('data-testid="tool-codex-source"')
    expect(markup).toContain('data-testid="tool-claude-source"')
    expect(markup).not.toMatch(/data-testid="tool-codex-primary"[^>]*>(?:<[^>]+>)*打开</)
    // 别的工具照旧。
    expect(markup).toMatch(/data-testid="tool-claude-primary"[^>]*>(?:<[^>]+>)*打开</)
    // 页头也不能还说「都配好了」。
    expect(markup).toContain('Codex CLI 非星芒安装，无法在星芒中打开，请点击卡片上的「使用星芒安装」。')
    expect(markup).not.toContain('已安装的工具均已配置')
  })

  it('offers the app install on the top card when the unrecognised Codex is the first installed tool', () => {
    const missing = { ...cliStatus, installed: false, version: null }
    const base = snapshot({ claude: missing, codex: unrecognizedCodex, grok: missing, gemini: missing })
    const platform = { ...base.platform, cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' } }
    const markup = render({}, undefined, { snapshot: { ...base, platform } as ToolboxSnapshot })
    expect(markup).toMatch(/data-testid="home-hero-open"[^>]*>(?:<[^>]+>)*使用星芒安装</)
    expect(markup).not.toContain('data-testid="home-hero-pick-folder"')
  })

  it('names every unrecognised tool in the page head', () => {
    const markup = render({}, { claude: cliStatus, codex: unrecognizedCodex, grok: unrecognizedGrok, gemini: cliStatus })
    expect(markup).toContain('Codex CLI、Grok CLI 非星芒安装，无法在星芒中打开，请点击卡片上的「使用星芒安装」。')
  })

  it('does the same for an unrecognised Grok', () => {
    const markup = render({}, { claude: cliStatus, codex: cliStatus, grok: unrecognizedGrok, gemini: cliStatus })
    expect(markup).toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*使用星芒安装</)
    expect(markup).toContain('非星芒安装，无法在星芒中打开')
    expect(markup).toMatch(/data-testid="tool-codex-primary"[^>]*>(?:<[^>]+>)*打开</)
  })

  it('keeps the install progress on the card while the app copy is being installed', () => {
    const markup = render({ codex: { label: '正在安装', percent: 40, log: [] } },
      { claude: cliStatus, codex: unrecognizedCodex, grok: cliStatus, gemini: cliStatus })
    // 装的那一会儿卡上是进度条和「正在安装」，不再说打不开。
    expect(markup).toContain('aria-valuenow="40"')
    expect(markup).toContain('title="正在安装"')
    expect(markup).not.toContain('非星芒安装，无法在星芒中打开')
  })
})

describe('renderer-v2 home pinned update direction', () => {
  const advice = { recommendedVersion: '0.156.1', blockedReason: null, onRecommended: false, pinned: true, rollbackAvailable: true }

  it('does not render an update link for a Codex version ahead of its pinned recommendation', () => {
    const markup = render({}, {
      claude: cliStatus, grok: cliStatus, gemini: cliStatus,
      codex: { ...cliStatus, version: '0.157.0', latestVersion: '0.158.0', updateAvailable: true, versionAdvice: advice },
    })
    expect(markup).not.toContain('data-testid="tool-codex-update"')
    expect(markup).not.toContain('可更新到')
  })

  it('still renders an update for an older pinned Codex version', () => {
    const markup = render({}, {
      claude: cliStatus, grok: cliStatus, gemini: cliStatus,
      codex: { ...cliStatus, version: '0.150.0', latestVersion: '0.158.0', updateAvailable: true,
        versionAdvice: { ...advice, recommendedIsNewer: true } },
    })
    expect(markup).toContain('data-testid="tool-codex-update"')
  })
})


describe('renderer-v2 home account key bootstrap notice', () => {
  function bootstrapResult(overrides: Partial<AccountBootstrapResult> = {}): AccountBootstrapResult {
    return { readyKeys: [], configured: [], failed: [], skipped: [], warnings: [], networkBlocked: false, ...overrides }
  }
  const offline = '当前网络不可用。请联网后等待密钥自动同步，再确认工具连接状态。'

  it('offers 更新 next to the stale picture skill notice and keeps it out of the sync warnings', () => {
    const mark = '0123456789abcdef0123456789abcdef'
    const synced = { phase: 'verifying' as const, label: 'Key 同步完成', percent: 100, scope: 'scope' }
    const markup = render({}, undefined, { bootstrap: { ...synced, result: bootstrapResult({ imageSkillStale: mark }) } })
    expect(markup).toContain('data-testid="home-image-skill-stale"')
    expect(markup).toContain('画图技能为旧版本，其中有修改过的文件，未自动更新。点击「更新」将替换为最新版本，修改过的文件另存为备份。')
    expect(markup).toMatch(/data-testid="home-image-skill-update"[^>]*>(?:<[^>]+>)*更新</)
    expect(markup).toMatch(/data-testid="home-image-skill-dismiss"[^>]*aria-label="不再显示"|aria-label="不再显示"[^>]*data-testid="home-image-skill-dismiss"/)
    // Nothing failed this round: the customer edited those files on purpose, so there is nothing to re-sync.
    expect(markup).not.toContain('>重新同步<')
    // Without a mark, or with something that is not one, the home page says nothing about the skill.
    expect(render({}, undefined, { bootstrap: { ...synced, result: bootstrapResult() } })).not.toContain('home-image-skill-stale')
    expect(render({}, undefined, { bootstrap: { ...synced, result: bootstrapResult({ imageSkillStale: '../not-a-mark' }) } })).not.toContain('home-image-skill-stale')
  })

  it('says which tools the picture tool was just installed into and to reopen them', () => {
    const synced = { phase: 'verifying' as const, label: 'Key 同步完成', percent: 100, scope: 'scope', finishedAt: 1_700_000_000_000 }
    const markup = render({}, undefined, { bootstrap: { ...synced, result: bootstrapResult({ imageToolInstalled: ['codex'] }) } })
    expect(markup).toContain('data-testid="home-image-tool-installed"')
    expect(markup).toContain('画图工具已安装至 Codex。重新打开 Codex 后，输入「画一张图」即可使用。')
    expect(markup).toMatch(/data-testid="home-image-tool-installed-dismiss"[^>]*aria-label="关闭"|aria-label="关闭"[^>]*data-testid="home-image-tool-installed-dismiss"/)
    // Good news, not something to fix: no 重新同步 next to it.
    expect(markup).not.toContain('>重新同步<')
    const several = render({}, undefined, { bootstrap: { ...synced, result: bootstrapResult({ imageToolInstalled: ['grok', 'claude'] }) } })
    expect(several).toContain('画图工具已安装至 Claude Code、Grok CLI。重新打开上述工具后，输入「画一张图」即可使用。')
    // A round that registered nothing new says nothing.
    expect(render({}, undefined, { bootstrap: { ...synced, result: bootstrapResult() } })).not.toContain('home-image-tool-installed')
    expect(render({}, undefined, { bootstrap: { ...synced, result: bootstrapResult({ imageToolInstalled: ['gemini'] }) } })).not.toContain('home-image-tool-installed')
  })

  it('tells the user the client will write the keys itself once the network returns', () => {
    const markup = render({}, undefined, {
      bootstrap: {
        phase: 'verifying', label: 'Key 同步完成，部分工具待处理', percent: 100, scope: 'scope',
        result: bootstrapResult({ networkBlocked: true, failed: [{ provider: 'claude', message: networkFailureMessages.offline }] }),
      },
      onBootstrapRetry: () => undefined,
    })
    expect(markup).toContain(offline)
    // 「账号 Key 已同步」与一串网络失败原文同时出现过，自相矛盾，这里钉住它不再回来。
    expect(markup).not.toContain('账号 Key 已同步')
    expect(markup).toContain('>重新同步<')
  })

  it('shows a tool the account has not enabled as not enabled instead of waiting for a key', () => {
    const failure = { provider: 'grok' as const, message: '分组不存在、不可用或名称重复，请确认账号可用分组' }
    const keyless = keylessSnapshot('grok')
    // Without a failure, a tool with no key in its config reads as keyless.
    const waiting = render({}, undefined, { snapshot: keyless })
    expect(waiting).toContain('已安装，尚未关联当前账号')
    const markup = render({}, undefined, {
      snapshot: keyless,
      bootstrap: {
        phase: 'verifying', label: 'Key 同步完成，部分工具待处理', percent: 100, scope: 'scope',
        result: bootstrapResult({ failed: [failure] }),
      },
      onBootstrapRetry: () => undefined,
    })
    expect(markup).toContain('Grok CLI：当前账号尚未开通，如需使用请联系客服')
    expect(markup).toContain('账号未开通')
    expect(markup).not.toContain('已安装，尚未关联当前账号')
    expect(markup).not.toContain('分组')
    // Re-syncing cannot enable a tool on the account, so the banner offers no button for it.
    expect(markup).not.toContain('>重新同步<')
    // Without onHelp the card keeps the old primary and the banner offers nothing (0.2.22 打磨 B5 缺省 = 旧行为).
    expect(markup).toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*确认连接</)
    expect(markup).not.toContain('>联系客服<')
  })

  // 账号没开通的只有客服能开（主路卡点 F5）：横幅给「联系客服」，卡片主按钮也换成它，「确认连接」点进去的配置框帮不上忙。
  it('offers support instead of the configuration dialog for a tool the account has not enabled', () => {
    const failure = { provider: 'grok' as const, message: '分组不存在、不可用或名称重复，请确认账号可用分组' }
    const markup = render({}, undefined, {
      snapshot: keylessSnapshot('grok'),
      bootstrap: {
        phase: 'verifying', label: 'Key 同步完成，部分工具待处理', percent: 100, scope: 'scope',
        result: bootstrapResult({ failed: [failure] }),
      },
      onBootstrapRetry: () => undefined,
      onHelp: () => undefined,
    })
    expect(markup).toContain('data-testid="home-bootstrap-support"')
    expect(markup).not.toContain('>重新同步<')
    expect(markup).toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*联系客服</)
    expect(markup).not.toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*确认连接</)
    // A tool whose failure can be retried keeps both: resync for it, support for the one the account lacks.
    const mixed = render({}, undefined, {
      snapshot: keylessSnapshot('grok'),
      bootstrap: {
        phase: 'verifying', label: 'Key 同步完成，部分工具待处理', percent: 100, scope: 'scope',
        result: bootstrapResult({ failed: [failure, { provider: 'claude', message: '当前分组未返回可用模型' }] }),
      },
      onBootstrapRetry: () => undefined,
      onHelp: () => undefined,
    })
    expect(mixed).toContain('>重新同步<')
    expect(mixed).toContain('data-testid="home-bootstrap-support"')
  })

  it('keeps the original wording when the failure is not a network one', () => {
    const markup = render({}, undefined, {
      bootstrap: {
        phase: 'verifying', label: 'Key 同步完成，部分工具待处理', percent: 100, scope: 'scope',
        result: bootstrapResult({ failed: [{ provider: 'claude', message: '当前分组未返回可用模型' }] }),
      },
      onBootstrapRetry: () => undefined,
    })
    expect(markup).toContain('当前分组未返回可用模型')
    expect(markup).not.toContain(offline)
  })

  it('tells the user to wait and resync instead of waiting for the network when a certificate was swapped', () => {
    const certificate = '连接星芒时被网络设备拦截，本次密钥未写入。请稍候一两分钟后点击「重新同步」，如仍失败，请切换网络（如手机热点）。'
    const blocked = render({}, undefined, {
      bootstrap: {
        phase: 'verifying', label: 'Key 同步完成，部分工具待处理', percent: 100, scope: 'scope',
        result: bootstrapResult({ networkBlocked: true, networkBlockedByCertificate: true, failed: [{ provider: 'claude', message: networkFailureMessages.tls }] }),
      },
      onBootstrapRetry: () => undefined,
    })
    expect(blocked).toContain(certificate)
    expect(blocked).not.toContain(offline)
    expect(blocked).toContain('>重新同步<')
    const thrown = render({}, undefined, {
      bootstrap: { phase: 'syncing', label: 'Key 初始化没有完成', percent: 100, scope: 'scope', error: `账号 Key 初始化没有完成：${networkFailureMessages.tls}` },
      onBootstrapRetry: () => undefined,
    })
    expect(thrown).toContain(certificate)
    expect(thrown).not.toContain(offline)
  })

  it('offers the resync button the certificate notice asks for even when only uninstalled tools failed', () => {
    const markup = render({}, undefined, {
      bootstrap: {
        phase: 'verifying', label: 'Key 同步完成', percent: 100, scope: 'scope',
        result: bootstrapResult({ networkBlocked: true, networkBlockedByCertificate: true, configured: ['claude'] }),
      },
      onBootstrapRetry: () => undefined,
    })
    expect(markup).toContain('请稍候一两分钟后点击「重新同步」')
    expect(markup).toContain('>重新同步<')
  })

  it('uses the same wording when the whole bootstrap threw a network failure', () => {
    const markup = render({}, undefined, {
      bootstrap: { phase: 'syncing', label: 'Key 初始化没有完成', percent: 100, scope: 'scope', error: `账号 Key 初始化没有完成：${networkFailureMessages.dns}` },
      onBootstrapRetry: () => undefined,
    })
    expect(markup).toContain(offline)
    expect(markup).not.toContain('密钥写入失败：')
    expect(markup).not.toContain('账号 Key 初始化没有完成：')
  })

  it('still names a non-network bootstrap failure', () => {
    const markup = render({}, undefined, {
      bootstrap: { phase: 'syncing', label: 'Key 初始化没有完成', percent: 100, scope: 'scope', error: '星芒账号已变化，已停止本次密钥配置' },
      onBootstrapRetry: () => undefined,
    })
    expect(markup).toContain('密钥写入失败：星芒账号已变化，已停止本次密钥配置')
    expect(markup).not.toContain(offline)
  })

  // 已知12：「已给…配好密钥」只是说一声做完了，照右下角提示条的读完时长摆着就收起，不再整场挂着。
  it('reports a saved key without promising use when the current wallet is empty', () => {
    const balance = { quota: 0, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7.3, displayAmount: 0 } as HomeProps['balance']
    for (const partial of [false, true]) {
      const result = bootstrapResult({ configured: ['claude'], failed: partial ? [{ provider: 'grok', message: '未返回可用模型' }] : [] })
      const bootstrap = { phase: 'verifying' as const, label: '密钥已写入', percent: 100, scope: 'scope', result }
      const markup = render({}, undefined, { balance, bootstrap })
      expect(markup).toContain('已为 Claude Code 配置密钥，余额为零')
      expect(markup).not.toContain('配置密钥，请打开试用')
      if (partial) expect(markup).toContain('未返回可用模型')
    }
  })

  it('lets the all-done line go after the toast reading time', () => {
    const done = { phase: 'verifying' as const, label: 'Key 已写入，正在刷新工具状态', percent: 100, scope: 'scope', result: bootstrapResult({ configured: ['claude', 'codex'] }) }
    // 「已为 2 个工具配置密钥，请打开试用」去掉空格 16 个字：2400 + 4 × 200。
    expect(bootstrapNoticeExpiresAt({ ...done, finishedAt: 1_000 })).toBe(1_000 + 3_200)
    expect(render({}, undefined, { bootstrap: { ...done, finishedAt: Date.now() } })).toContain('已为 2 个工具配置密钥，请打开试用')
    expect(render({}, undefined, { bootstrap: { ...done, finishedAt: Date.now() - 60_000 } })).not.toContain('已为 2 个工具配置密钥，请打开试用')
    // 外壳没说什么时候做完的（旧调用方）就照旧一直摆着。
    expect(bootstrapNoticeExpiresAt(done)).toBeNull()
    expect(render({}, undefined, { bootstrap: done })).toContain('已为 2 个工具配置密钥，请打开试用')
  })

  it('keeps the line up while something still needs the user', () => {
    const finishedAt = Date.now() - 60_000
    const failed = render({}, undefined, {
      bootstrap: {
        phase: 'verifying', label: 'Key 同步完成，部分工具待处理', percent: 100, scope: 'scope', finishedAt,
        result: bootstrapResult({ configured: ['claude'], failed: [{ provider: 'grok', message: '当前分组未返回可用模型' }] }),
      },
      onBootstrapRetry: () => undefined,
    })
    expect(failed).toContain('已为 Claude Code 配置密钥，请打开试用')
    expect(failed).toContain('当前分组未返回可用模型')
    const warned = render({}, undefined, {
      bootstrap: {
        phase: 'verifying', label: 'Key 已写入，正在刷新工具状态', percent: 100, scope: 'scope', finishedAt,
        result: bootstrapResult({ configured: ['claude'], warnings: ['密钥同步阶段：fixture'] }),
      },
    })
    expect(warned).toContain('密钥同步阶段：fixture')
    expect(bootstrapNoticeExpiresAt({
      phase: 'verifying', label: 'Key 同步完成，部分工具待处理', percent: 100, scope: 'scope', finishedAt,
      result: bootstrapResult({ networkBlocked: true, configured: ['claude'] }),
    })).toBeNull()
  })

  // yoyo 10-8：线路的事不要太多提示。跟着连接线路改工具配置的那一轮首页不摆进度、只换了线路也不说「已完成…」，
  // 出了错照常说；首页也不再有切线路的黄条和「要重开」那句。
  const followedRoute = (overrides: Partial<AccountBootstrapResult> = {}) => ({
    phase: 'verifying' as const, label: 'Key 已写入，正在刷新工具状态', percent: 100, scope: 'scope', quiet: true,
    result: bootstrapResult({ configured: ['codex'], routeFollowed: ['codex'], ...overrides }),
  })

  // #1104 第 7 条：新客户第一次登录、一个工具都没装时，不说「正在为 工具写入密钥」。
  it('says it is preparing the account key when no installed tool takes one', () => {
    const missing = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
    const progress = { phase: 'syncing' as const, label: '正在同步账号专属密钥', percent: 15, scope: 'scope' }
    const base = snapshot({ claude: missing, codex: missing, grok: missing, gemini: missing })
    const platform = { ...base.platform, cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' } }
    const fresh = render({}, undefined, { snapshot: { ...base, platform } as ToolboxSnapshot, bootstrap: progress })
    expect(fresh).toContain(progress.label)
    expect(fresh).not.toContain('写入密钥（')
    for (const [phase, label] of [
      ['syncing', progress.label], ['inspecting', '正在检查已安装工具和连接来源'],
      ['configuring', '正在核对订阅分组和工具设置'], ['verifying', '正在复核工具配置'],
    ] as const) {
      const html = render({}, undefined, { bootstrap: { ...progress, phase, label } })
      expect(html).toContain(label)
      expect(html).not.toContain('写入密钥（')
      expect(html).not.toContain('（15%）')
    }
  })

  it('shows no progress while it quietly moves the tools to the current line', () => {
    const markup = render({}, undefined, { bootstrap: { phase: 'configuring', label: '正在为 1 个工具写入密钥', percent: 65, scope: 'scope', quiet: true } })
    expect(markup).not.toContain('正在为 1 个工具写入密钥')
    expect(markup).not.toContain('data-testid="home-bootstrap-progress"')
  })

  it('still says when the quiet round did not finish', () => {
    const markup = render({}, undefined, {
      bootstrap: { phase: 'syncing', label: '正在同步账号专属密钥', percent: 5, scope: 'scope', quiet: true, error: '星芒账号已变化，已停止本次密钥配置' },
      onBootstrapRetry: () => undefined,
    })
    expect(markup).toContain('role="alert"')
    expect(markup).toContain('>重新同步<')
  })

  it('does not announce a round that only moved the tools to the current line', () => {
    expect(render({}, undefined, { bootstrap: followedRoute() })).not.toContain('data-testid="home-bootstrap-')
    // 开机那一轮不是悄悄的那一轮，只换了线路也一样不说。
    expect(render({}, undefined, { bootstrap: { ...followedRoute(), quiet: undefined } })).not.toContain('data-testid="home-bootstrap-')
    // 同一轮里真写了 Key 的照常说。
    expect(render({}, undefined, { bootstrap: followedRoute({ configured: ['claude', 'codex'] }) })).toContain('已为 2 个工具配置密钥，请打开试用')
  })

  it('still shows the failures of a round that moved the tools, without a word about the line', () => {
    const markup = render({}, undefined, {
      bootstrap: followedRoute({ configured: [], routeFollowed: undefined, failed: [{ provider: 'codex', message: configurationFailureMessages.relayMismatch }] }),
      onBootstrapRetry: () => undefined,
    })
    expect(markup).toContain(configurationFailureMessages.relayMismatch)
    expect(markup).toContain('>重新同步<')
    expect(markup).not.toContain('连接线路')
  })
})

/**
 * 第三批候选 10：macOS 上 Python 归客户自己装，原来那颗按钮直接把人丢到英文官网。
 * 第十六批 2 起 Mac 上的 Node.js 由应用准备（managed）。Darwin-only 的分支在 Linux
 * 沙箱里只能靠注入平台能力来演，这里演的是渲染层拿到这组能力后的表现，不是真机行为。
 */
describe('renderer-v2 home missing runtime guidance on macOS', () => {
  function runtimeSnapshot(platform: 'windows' | 'macos' | 'linux', missing: { node?: boolean; python?: boolean }): ToolboxSnapshot {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const python = platform === 'windows' ? 'managed' : 'external'
    return {
      ...base,
      platform: { ...base.platform, platform, nodeRuntimeInstall: 'managed', pythonRuntimeInstall: python },
      system: {
        ...base.system,
        runtime: {
          ...base.system.runtime,
          node: missing.node ? { installed: false, version: null, detectionFailed: false } : runtime,
          python: missing.python ? { installed: false, version: null, detectionFailed: false } : runtime,
        },
      },
    } as unknown as ToolboxSnapshot
  }

  it('lets a Mac customer prepare Node.js with one button instead of Terminal steps', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('macos', { node: true }) })
    expect(markup).toContain('data-testid="home-runtime-node-managed"')
    expect(markup).toContain('此 Mac 尚未安装 Node.js')
    expect(markup).toContain('无需输入开机密码')
    expect(markup).toContain('准备 Node.js')
    // 终端和 Homebrew 那套挪进教程，首页不再放。
    expect(markup).not.toContain('data-testid="home-runtime-guide-node"')
    expect(markup).not.toContain('brew install node')
    expect(markup).not.toContain('前往官网下载 Node.js')
    // Mac 上不提权，Windows 那句管理员授权不能出现。
    expect(markup).not.toContain('data-testid="home-runtime-node-elevation"')
  })

  // Linux 版拆分 ②：原来这里是「去官网下载 Node.js」加一段「请使用系统自带的包管理器安装」。
  it('lets a Linux customer prepare Node.js with one button instead of a website', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('linux', { node: true }) })
    expect(markup).toContain('data-testid="home-runtime-node-managed"')
    expect(markup).toContain('本机尚无可用的 Node.js')
    expect(markup).toContain('准备 Node.js')
    expect(markup).not.toContain('data-testid="home-runtime-guide-node"')
    expect(markup).not.toContain('前往官网下载 Node.js')
    expect(markup).not.toContain('包管理器')
    expect(markup).not.toContain('data-testid="home-runtime-node-elevation"')
  })

  it('shows the Mac Node.js notice only while Node.js is missing', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('macos', {}) })
    expect(markup).not.toContain('data-testid="home-runtime-node-managed"')
  })

  it('still offers the manual route for a Mac that insists on installing Node.js by hand', () => {
    // 渲染层拿到 external（例如以后某个平台又改回让客户自己装）时，步骤照旧给全。
    const base = runtimeSnapshot('macos', { node: true })
    const external = { ...base, platform: { ...base.platform, nodeRuntimeInstall: 'external' } } as ToolboxSnapshot
    const markup = render({}, undefined, { snapshot: external })
    expect(markup).toContain('data-testid="home-runtime-guide-node"')
    expect(markup).toContain('brew install node')
    expect(markup).not.toContain('data-testid="home-runtime-node-managed"')
  })

  function gitMissingOn(platform: 'windows' | 'macos'): ToolboxSnapshot {
    const base = runtimeSnapshot(platform, {})
    return {
      ...base,
      system: { ...base.system, runtime: { ...base.system.runtime, git: { installed: false, version: null, detectionFailed: false } } },
    } as unknown as ToolboxSnapshot
  }

  it('offers the Install Git button on a Mac and says Apple will show its own window', () => {
    const markup = render({}, undefined, { snapshot: gitMissingOn('macos') })
    expect(markup).toContain('data-testid="home-runtime-git"')
    const hint = markup.slice(markup.indexOf('data-testid="home-runtime-git-hint"'))
    expect(hint.slice(0, hint.indexOf('</p>'))).toContain('并在系统弹出的窗口中点击“安装”')
    expect(markup).not.toMatch(/xcode-select|brew install git/)
  })

  it('tells the Mac customer what to click while the Apple installer is open', () => {
    const job = { label: '正在准备安装 Git', log: [] } as unknown as ToolJob
    const markup = render({ git: job }, undefined, { snapshot: gitMissingOn('macos') })
    expect(markup).toContain('data-testid="home-runtime-git-waiting"')
    expect(markup).toContain('请在系统弹出的窗口中点击“安装”')
    expect(markup).not.toContain('data-testid="home-runtime-git-hint"')
    // Windows 代装全程在软件里完成，没有这一句。
    const windows = render({ git: job }, undefined, { snapshot: gitMissingOn('windows') })
    expect(windows).not.toContain('data-testid="home-runtime-git-waiting"')
  })

  // 第二十八批 C：命令行工具都不用 Python 了，这段改说「要装的话」，不再说 Gemini 要它、劝另装一份。
  it('gives Python its own block, saying no command-line tool needs it', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('macos', { python: true }) })
    expect(markup).toContain('data-testid="home-runtime-guide-python"')
    expect(markup).toContain('brew install python')
    expect(markup).toContain('命令行工具均不依赖它，仅个别插件需要')
    expect(markup).not.toContain('四个命令行工具')
    expect(markup).toContain('如需使用，请任选以下一种方式安装')
    expect(markup).not.toContain('Gemini CLI 需要它')
    expect(markup).not.toContain('版本可能过旧')
    expect(markup).toContain('前往官网下载 Python（可选环境）')
    expect(markup).toContain('data-testid="home-runtime-python"')
    expect(markup).toContain('data-testid="home-runtime-tutorial"')
    expect(markup).toContain('安装 Python 的完整步骤另见教程')
    // Node 没缺就不该多出一段 Node 的步骤。
    expect(markup).not.toContain('data-testid="home-runtime-guide-node"')
  })

  // Linux 版拆分 ③：Linux 上命令行工具都用不到 Python。原来这里写「Gemini CLI 需要它；macOS 自带的…」，
  // 按钮把人送去 python.org（那里给 Linux 的只有源码包），「看教程」进的是 Mac 的章节。
  it('tells a Linux customer Python is optional and never sends them to python.org or the Mac chapter', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('linux', { python: true }) })
    expect(markup).toContain('data-testid="home-runtime-guide-python"')
    expect(markup).toContain('命令行工具均不依赖它')
    expect(markup).not.toContain('四个命令行工具')
    expect(markup).toContain('sudo apt install python3')
    expect(markup).not.toContain('data-testid="home-runtime-python"')
    expect(markup).not.toContain('前往官网下载 Python')
    expect(markup).not.toContain('data-testid="home-runtime-tutorial"')
    expect(markup).not.toContain('完整步骤在教程里')
    expect(markup).not.toContain('Gemini CLI 需要它')
    expect(markup).not.toContain('macOS')
  })

  it('leaves Windows exactly as it was: the app installs both, so no extra steps', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('windows', { node: true, python: true }) })
    expect(markup).not.toContain('data-testid="home-runtime-guide-node"')
    expect(markup).not.toContain('data-testid="home-runtime-guide-python"')
    expect(markup).not.toContain('data-testid="home-runtime-tutorial"')
    expect(markup).toContain('准备 Node.js')
    // 运行环境那一行写「Python（可选）」，按钮只写「安装」（v4）。
    expect(markup).toContain('<strong>Python（可选）</strong>')
    expect(markup).toMatch(/data-testid="home-runtime-python"[^>]*>(?:<[^>]+>)*安装</)
  })

  it('says the UAC prompt is coming before the Windows user presses install', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('windows', { node: true, python: true }) })
    expect(markup).toContain('data-testid="home-runtime-node-elevation"')
    expect(markup).toContain('此步骤需要管理员授权')
    // Python 按当前用户装，不提权，所以这句只出现一次。
    expect(markup.match(/此步骤需要管理员授权/g)).toHaveLength(1)
    expect(markup).not.toContain('Python 才装得上')
  })

  it('warns on the Codex desktop row too, because its Appx install elevates as well', () => {
    const base = runtimeSnapshot('windows', {})
    const windowsDesktopMissing = {
      ...base,
      platform: { ...base.platform, codexDesktop: { ...base.platform.codexDesktop, launch: true, install: 'managed' } },
      system: {
        ...base.system,
        desktopApps: { codex: { installed: false, detectionFailed: false, appVersion: null } },
      },
    } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, { snapshot: windowsDesktopMissing })
    expect(markup).toContain('安装时需要管理员授权')
  })

  it('says on the Codex desktop row that the installed version is known not to start', () => {
    const base = runtimeSnapshot('windows', {})
    const brokenDesktop = {
      ...base,
      platform: { ...base.platform, codexDesktop: { ...base.platform.codexDesktop, launch: true, install: 'managed' } },
      system: {
        ...base.system,
        desktopApps: { codex: { installed: true, detectionFailed: false, version: '26.924.2738.0', appVersion: '26.924.2738', path: 'C:\\fixture' } },
      },
    } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, { snapshot: brokenDesktop })
    expect(markup).toContain('该版本（26.924.2738.0）在部分电脑上无法打开')
    expect(markup).toContain('如急需使用，可先使用 Codex CLI')
  })

  it('keeps the elevation notice off macOS, where nothing here elevates', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('macos', { node: true }) })
    expect(markup).not.toContain('data-testid="home-runtime-node-elevation"')
    expect(markup).not.toContain('此步骤需要管理员授权')
  })

  it('keeps the elevation notices off a Windows app that already runs with administrator rights', () => {
    // 已知19：自带 Administrator 之类，装 Node.js 和 Codex 桌面端都不弹授权窗口。
    const base = runtimeSnapshot('windows', { node: true })
    const elevated = {
      ...base,
      platform: { ...base.platform, processElevated: true, codexDesktop: { ...base.platform.codexDesktop, launch: true, install: 'managed' } },
      system: { ...base.system, desktopApps: { codex: { installed: false, detectionFailed: false, appVersion: null } } },
    } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, { snapshot: elevated })
    expect(markup).toContain('准备 Node.js')
    expect(markup).not.toContain('data-testid="home-runtime-node-elevation"')
    expect(markup).not.toContain('管理员授权')
    expect(markup).not.toContain('授权窗口')
  })

  it('stays quiet when the probe failed, because then nobody knows whether it is installed', () => {
    const base = runtimeSnapshot('macos', { node: true })
    const failed = {
      ...base,
      system: { ...base.system, runtime: { ...base.system.runtime, node: { installed: false, version: null, detectionFailed: true } } },
    } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, { snapshot: failed })
    expect(markup).not.toContain('data-testid="home-runtime-guide-node"')
    expect(markup).not.toContain('data-testid="home-runtime-node-managed"')
    // 检测失败给「重新检测」：说不准装没装，不先劝人去装。
    expect(markup).toContain('data-testid="home-runtime-rescan"')
    expect(markup).not.toContain('data-testid="home-runtime-node"')
  })

  it('says nothing about installing runtimes once both are present', () => {
    const markup = render({}, undefined, { snapshot: runtimeSnapshot('macos', {}) })
    expect(markup).not.toContain('data-testid="home-runtime-guide-node"')
    expect(markup).not.toContain('data-testid="home-runtime-guide-python"')
    expect(markup).not.toContain('data-testid="home-runtime-tutorial"')
    expect(markup).not.toContain('brew install')
  })

  describe('a tool whose configuration was edited outside the app', () => {
    function editedSnapshot(): ToolboxSnapshot {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      return {
        ...base,
        config: {
          ...base.config,
          providers: { ...base.config.providers, claude: { ...providerConfig, configurationOwnership: 'changed' } },
        },
      } as unknown as ToolboxSnapshot
    }

    it('says so on the row and offers to write the account Key back', () => {
      const markup = render({}, undefined, { snapshot: editedSnapshot(), onRewriteKey: () => undefined, onKeepConfig: () => undefined })
      expect(markup).toContain('配置已变更')
      expect(markup).toContain('配置已被其他程序修改，未使用当前账号的密钥')
      expect(markup).toContain('data-testid="tool-claude-rewrite-key"')
      expect(markup).toContain('>重新写入密钥<')
      // 站点名永远不上屏，文案以「当前账号」为主语。
      expect(markup).not.toContain('solov')
    })

    it('leaves the other tools on their usual state', () => {
      const markup = render({}, undefined, { snapshot: editedSnapshot(), onRewriteKey: () => undefined })
      expect(markup).not.toContain('data-testid="tool-codex-rewrite-key"')
      expect(markup).toContain('data-testid="tool-codex-source"')
    })

    it('keeps the old row untouched when the host offers no rewrite action', () => {
      const markup = render({}, undefined, { snapshot: editedSnapshot() })
      expect(markup).toContain('配置已变更')
      expect(markup).not.toContain('data-testid="tool-claude-rewrite-key"')
    })
  })

  // Codex 老配置把当前账号写在它不认的 openai 名下：原来首页照样显示已配好，打开才报 Key 无效。
  describe('a Codex configuration Codex itself ignores', () => {
    function shadowedSnapshot(): ToolboxSnapshot {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      return {
        ...base,
        config: {
          ...base.config,
          providers: { ...base.config.providers, codex: { ...providerConfig, configurationOwnership: 'account', codexProviderShadowed: true } },
        },
      } as unknown as ToolboxSnapshot
    }

    it('stops calling the row ready and offers to fix it', () => {
      const markup = render({}, undefined, { snapshot: shadowedSnapshot(), onSwitchAccount: () => undefined })
      expect(markup).toContain('连接设置待修复')
      expect(markup).toContain('配置中有一项 Codex 无法识别，打开后将无法连接')
      expect(markup).toContain('data-testid="tool-codex-repair-codex"')
      expect(markup).toContain('立即修复')
      // 修完就能用，「打开」照旧给，点下去先修再打开。
      expect(markup).toMatch(/data-testid="tool-codex-primary"[^>]*>(?:<[^>]+>)*打开/)
      // 来源仍是当前账号，「切回官方账号」那一项不能丢。
      expect(markup).not.toContain('solov')
    })

    it('leaves Claude Code on its usual state', () => {
      const markup = render({}, undefined, { snapshot: shadowedSnapshot(), onSwitchAccount: () => undefined })
      expect(markup).not.toContain('data-testid="tool-claude-repair-codex"')
      expect(markup).toContain('data-testid="tool-claude-source"')
    })
  })

  // 2026-10-02 客户报的「无法加载组织设置」：Codex 自己读不了 config.toml，命令行和桌面端都打不开。
  // 原来首页把它当成没有配置，写的是「还没配 Key」。
  describe('a configuration the tool itself cannot read', () => {
    const brokenDetail = 'Codex 无法读取此配置，打开时将报错。修复前将先备份，历史会话保留'
    function brokenSnapshot(codex: Record<string, unknown> = {}): ToolboxSnapshot {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      return {
        ...base,
        platform: { ...base.platform, codexDesktop: { ...base.platform.codexDesktop, launch: true, install: 'managed' } },
        config: {
          ...base.config,
          providers: { ...base.config.providers, codex: { ...providerConfig, configurationOwnership: 'account', configBroken: true, ...codex } },
        },
      } as unknown as ToolboxSnapshot
    }
    function rowButton(markup: string, testId: string): string {
      const index = markup.indexOf(`data-testid="${testId}"`)
      return index < 0 ? '' : markup.slice(markup.lastIndexOf('<button', index), markup.indexOf('</button>', index))
    }
    function toolRow(markup: string, tool: string): string {
      const start = markup.indexOf(`data-testid="tool-row-${tool}"`)
      const next = markup.indexOf('data-testid="tool-row-', start + 1)
      return start < 0 ? '' : markup.slice(start, next < 0 ? undefined : next)
    }

    it('says the file is broken on both Codex rows and offers the fix on each', () => {
      const markup = render({}, undefined, { snapshot: brokenSnapshot(), onRepairConfig: () => undefined })
      for (const tool of ['codex', 'codexDesktop']) {
        const row = toolRow(markup, tool)
        expect(row, tool).toContain('配置已损坏')
        expect(row, tool).toContain(`>${brokenDetail}<`)
        const button = rowButton(row, `tool-${tool}-repair-config`)
        expect(button, tool).toContain('title="修改前将自动备份原设置"')
        expect(button, tool).toContain('立即修复')
      }
      expect(markup).not.toContain('solov')
    })

    it('no longer reports a file it cannot parse as a missing key', () => {
      const unparsed = brokenSnapshot({ matchesRelay: false, actualBaseUrl: '', model: '', configurationOwnership: 'missing' })
      const markup = render({}, undefined, { snapshot: unparsed, onRepairConfig: () => undefined })
      for (const tool of ['codex', 'codexDesktop']) {
        expect(toolRow(markup, tool), tool).toContain('配置已损坏')
        expect(toolRow(markup, tool), tool).not.toContain('已安装，尚未关联当前账号')
        expect(toolRow(markup, tool), tool).toContain(`data-testid="tool-${tool}-repair-config"`)
      }
    })

    it('says so on a ChatGPT login too, instead of calling it the official account', () => {
      const chatgpt = brokenSnapshot({ hasApiKey: false, matchesRelay: false, actualBaseUrl: '', codexAuthMode: 'chatgpt', configurationOwnership: 'missing' })
      const markup = render({}, undefined, { snapshot: chatgpt, onRepairConfig: () => undefined })
      for (const tool of ['codex', 'codexDesktop']) {
        expect(toolRow(markup, tool), tool).toContain('配置已损坏')
        expect(toolRow(markup, tool), tool).toContain(`data-testid="tool-${tool}-repair-config"`)
      }
    })

    it('puts the broken file ahead of the fixes that would have to read it', () => {
      const markup = render({}, undefined, { snapshot: brokenSnapshot({ codexProviderShadowed: true }), onRepairConfig: () => undefined, onSwitchAccount: () => undefined })
      expect(toolRow(markup, 'codex')).toContain('配置已损坏')
      expect(markup).not.toContain('连接设置待修复')
      expect(markup).not.toContain('data-testid="tool-codex-repair-codex"')
    })

    it('leaves the other tools on their usual state', () => {
      const markup = render({}, undefined, { snapshot: brokenSnapshot(), onRepairConfig: () => undefined })
      expect(toolRow(markup, 'claude')).toContain('data-testid="tool-claude-source"')
      expect(toolRow(markup, 'claude')).not.toContain('data-testid="tool-claude-repair-config"')
    })

    it('shows the state without a button when the host offers no fix', () => {
      const markup = render({}, undefined, { snapshot: brokenSnapshot() })
      expect(toolRow(markup, 'codex')).toContain('配置已损坏')
      expect(markup).not.toContain('-repair-config"')
    })

    // 两行读的是同一份配置：从哪一行点的，两行都是「正在修复」，菜单收起，不会再叠一次重置。
    it('keeps both Codex rows busy while the fix runs', () => {
      const markup = render({ 'repair-config:codex': { label: brokenDetail, log: [brokenDetail] } }, undefined, { snapshot: brokenSnapshot(), onRepairConfig: () => undefined })
      for (const tool of ['codex', 'codexDesktop']) {
        expect(rowButton(markup, `tool-${tool}-repair-config`), tool).toContain('正在修复')
        expect(toolRow(markup, tool), tool).not.toContain('aria-haspopup="menu"')
      }
      expect(toolRow(markup, 'claude')).not.toContain('正在修复')
    })

    // 已知44：星芒自己也读不出 Key 时，原来按「文件在、没 Key」把 Claude Code（还有已下线的 Gemini CLI）写成「官方账号」。
    const unreadable = { hasApiKey: false, matchesRelay: false, actualBaseUrl: '', model: '', configurationOwnership: 'missing' }
    function withConfig(providers: Record<string, Record<string, unknown>>): ToolboxSnapshot {
      const base = brokenSnapshot({ configBroken: false })
      const entries = Object.entries(providers).map(([id, value]) => [id, { ...providerConfig, ...value }])
      return { ...base, config: { ...base.config, providers: { ...base.config.providers, ...Object.fromEntries(entries) } } } as unknown as ToolboxSnapshot
    }

    it('says a Claude Code settings file is broken instead of calling it the official account', () => {
      const broken = withConfig({ claude: { ...unreadable, configBroken: true }, gemini: { ...unreadable, configBroken: true } })
      const markup = render({}, undefined, { snapshot: broken, onRepairConfig: () => undefined })
      const row = toolRow(markup, 'claude')
      expect(row).toContain('配置已损坏')
      expect(row).toContain('>Claude Code 无法读取此配置，打开时将报错。修复前将先备份，历史会话保留<')
      expect(row).not.toContain('官方账号')
      expect(rowButton(row, 'tool-claude-repair-config')).toContain('立即修复')
      expect(toolRow(markup, 'codex')).toContain('data-testid="tool-codex-source"')
      // 已下线的 Gemini CLI 那份坏配置不再有一行，也不给「立即修复」。
      expect(markup).not.toContain('data-testid="tool-row-gemini"')
      expect(markup).not.toContain('tool-gemini-repair-config')
      expect(markup).not.toContain('Gemini')
    })

    it('says Codex cannot read its login on both Codex rows', () => {
      const markup = render({}, undefined, { snapshot: withConfig({ codex: { ...unreadable, codexAuthBroken: true } }), onRepairConfig: () => undefined })
      for (const tool of ['codex', 'codexDesktop']) {
        const row = toolRow(markup, tool)
        expect(row, tool).toContain('配置已损坏')
        expect(row, tool).toContain('>Codex 无法读取登录信息，打开时将要求重新登录。修复前将先备份，历史会话保留<')
        expect(row, tool).not.toContain('官方账号')
        expect(rowButton(row, `tool-${tool}-repair-config`), tool).toContain('立即修复')
      }
    })

    it('says the config file first when Codex can read neither file', () => {
      const markup = render({}, undefined, { snapshot: brokenSnapshot({ codexAuthBroken: true }), onRepairConfig: () => undefined })
      expect(toolRow(markup, 'codex')).toContain(`>${brokenDetail}<`)
      expect(markup).not.toContain('读不了登录信息')
    })

    it('still calls a readable setup without a key the official account', () => {
      const markup = render({}, undefined, { snapshot: withConfig({ claude: unreadable }), onRepairConfig: () => undefined })
      expect(toolRow(markup, 'claude')).toContain('官方账号')
      expect(toolRow(markup, 'claude')).not.toContain('配置已损坏')
    })

    // 开机先画的是上次的检测结果，文件可能已经被改好了，等这次的结果再说。
    it('waits for this run\'s check before calling the file broken', () => {
      const base = brokenSnapshot()
      const cached = { ...base, system: { ...base.system, cachedAt: '2026-10-06T00:00:00.000Z' } } as unknown as ToolboxSnapshot
      const markup = render({}, undefined, { snapshot: cached, onRepairConfig: () => undefined })
      expect(markup).toContain('data-testid="tool-row-codex"')
      expect(markup).not.toContain('配置已损坏')
      expect(markup).not.toContain('-repair-config"')
    })
  })

  // 卸载后换了文件夹重装、挪了软件、换装了 Node.js：写进工具里的提醒设置还指着旧位置，每一轮都报一行错。
  describe('reminder settings that point at an old location', () => {
    function staleSnapshot(): ToolboxSnapshot {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      return {
        ...base,
        config: {
          ...base.config,
          providers: { ...base.config.providers, claude: { ...providerConfig, configurationOwnership: 'account', cliHooksStale: true } },
        },
      } as unknown as ToolboxSnapshot
    }

    it('says the reminder settings need fixing, offers the fix and still opens the tool', () => {
      const markup = render({}, undefined, { snapshot: staleSnapshot(), onRepairHooks: () => undefined })
      expect(markup).toContain('通知设置待修复')
      expect(markup).toContain('「完成通知」设置指向旧位置，每次运行将多出一条报错')
      expect(markup).toContain('data-testid="tool-claude-repair-hooks"')
      expect(markup).toMatch(/data-testid="tool-claude-primary"[^>]*>(?:<[^>]+>)*打开/)
      expect(markup).not.toContain('data-testid="tool-codex-repair-hooks"')
    })

    it('shows no fix button when the host offers none', () => {
      const markup = render({}, undefined, { snapshot: staleSnapshot() })
      expect(markup).not.toContain('data-testid="tool-claude-repair-hooks"')
    })

    // 第十八批 1b：打开软件时已经替客户改好了，不改状态、不给按钮。那一句改成右下角说一次（yoyo 2026-10-25）：
    // 原来挂在卡片中间那行，软件开着就一直在，还顶掉了线路和版本。
    it('keeps the card on its usual line after the reminder settings were fixed on startup', () => {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      const repaired = {
        ...base,
        config: {
          ...base.config,
          providers: { ...base.config.providers, claude: { ...providerConfig, configurationOwnership: 'account', cliHooksStale: false, cliHooksAutoRepaired: true } },
        },
      } as unknown as ToolboxSnapshot
      const markup = render({}, undefined, { snapshot: repaired, onRepairHooks: () => undefined })
      expect(markup).not.toContain('自动改好')
      expect(markup).toMatch(/data-testid="tool-row-claude"[\s\S]*?fixture-model · v1\.2\.3/)
      expect(markup).not.toContain('通知设置待修复')
      expect(markup).not.toContain('data-testid="tool-claude-repair-hooks"')
      expect(markup).toMatch(/data-testid="tool-claude-primary"[^>]*>(?:<[^>]+>)*打开/)
    })

    it('announces each tool once per run, counting the two Codex rows as one', () => {
      expect(hookRepairsToAnnounce(['codex', 'codex', 'claude'], new Set())).toEqual(['codex', 'claude'])
      expect(hookRepairsToAnnounce(['codex', 'claude'], new Set<ProviderId>(['codex']))).toEqual(['claude'])
      expect(hookRepairsToAnnounce(['codex'], new Set<ProviderId>(['codex']))).toEqual([])
    })

    // 窗口缩在托盘久了界面会重新加载（#1411），说过的那几家记在窗口的 sessionStorage 里带过去。
    it('reads back the tools already announced before the window reloaded', () => {
      expect(parseAnnouncedHookRepairs('codex,claude')).toEqual(['codex', 'claude'])
      expect(parseAnnouncedHookRepairs('codex,,nope')).toEqual(['codex'])
      expect(parseAnnouncedHookRepairs(null)).toEqual([])
    })

    it('names the fixed tools the way the home page does', () => {
      expect(cliHooksAutoRepairedText(['codex'])).toBe('已自动修复 Codex 的「完成通知」设置，原设置已备份至「设置 › 备份迁移」。')
      expect(cliHooksAutoRepairedText(['claude', 'grok'])).toBe('已自动修复 Claude Code、Grok CLI 的「完成通知」设置，原设置已备份至「设置 › 备份迁移」。')
    })

    // 客户自己装了 Git 或 PowerShell 7，Windows 版 Grok 换了命令行，写下去的那种写法跑不起来了。
    it('says Grok switched its command line when that is why the hooks need fixing', () => {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      const shellChanged = {
        ...base,
        config: {
          ...base.config,
          providers: { ...base.config.providers, grok: { ...providerConfig, configurationOwnership: 'account', cliHooksStale: true, cliHooksShellChanged: true } },
        },
      } as unknown as ToolboxSnapshot
      const markup = render({}, undefined, { snapshot: shellChanged, onRepairHooks: () => undefined })
      expect(markup).toContain('Grok 命令行已变更，通知设置需同步更新，否则每次运行将多出一条报错')
      expect(markup).not.toContain('「做完弹通知」的设置记着旧地址')
      expect(markup).toContain('data-testid="tool-grok-repair-hooks"')
    })

    // Windows 上只装 Grok 时没有运行环境，做完提醒和防睡写不上：说缺什么，给「启用」，Grok 照样能打开。
    function missingSnapshot(nodeInstalled: boolean): ToolboxSnapshot {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      return {
        ...base,
        system: { ...base.system, runtime: { ...base.system.runtime, node: { installed: nodeInstalled, version: nodeInstalled ? '24.6.0' : null, detectionFailed: false } } },
        config: {
          ...base.config,
          providers: { ...base.config.providers, grok: { ...providerConfig, configurationOwnership: 'account', cliHooksStale: false, cliHooksMissing: true } },
        },
      } as unknown as ToolboxSnapshot
    }

    it('says which two things Grok is missing and offers to add them without technical words', () => {
      const markup = render({}, undefined, { snapshot: missingSnapshot(false), onRepairHooks: () => undefined })
      expect(markup).toContain('「完成与出错通知」和「运行时防止休眠」尚未启用，点击「启用」将先准备运行环境')
      expect(markup).toContain('data-testid="tool-grok-add-hooks"')
      expect(markup).not.toContain('data-testid="tool-grok-repair-hooks"')
      expect(markup).not.toContain('通知设置待修复')
      expect(markup).toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*打开/)
      expect(markup).not.toContain('data-testid="tool-claude-add-hooks"')
    })

    it('offers to add them straight away once the computer already has what they need', () => {
      const markup = render({}, undefined, { snapshot: missingSnapshot(true), onRepairHooks: () => undefined })
      expect(markup).toContain('「完成与出错通知」和「运行时防止休眠」尚未启用，点击「启用」即可开启')
      expect(markup).toContain('data-testid="tool-grok-add-hooks"')
    })
  })

  // 以前用 CC Switch 配过的电脑：登录后软件不改来源没确认的配置，工具还连着以前那家，
  // 以前首页只挂一个中性的「正在使用其他来源的配置」。现在要说清是 CC Switch，并给一颗按钮。
  describe('a tool still configured by CC Switch', () => {
    function buttonTag(markup: string, testId: string): string {
      const index = markup.indexOf(`data-testid="${testId}"`)
      expect(index, `没有渲染出 ${testId}`).toBeGreaterThan(-1)
      const opening = markup.lastIndexOf('<', index)
      const start = markup.startsWith('<button', opening) ? opening : markup.indexOf('<button', index)
      return markup.slice(start, markup.indexOf('>', start) + 1)
    }
    function ccSwitchSnapshot(leftover: 'proxy' | 'provider', extra: Record<string, unknown> = {}): ToolboxSnapshot {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      return {
        ...base,
        config: {
          ...base.config,
          providers: { ...base.config.providers, claude: {
            ...providerConfig, matchesRelay: false, actualBaseUrl: 'https://elsewhere.example', configurationOwnership: 'unknown', ccSwitchLeftover: leftover, ...extra,
          } },
        },
      } as unknown as ToolboxSnapshot
    }

    it('names CC Switch and offers a one-click restore to the current account', () => {
      const markup = render({}, undefined, { snapshot: ccSwitchSnapshot('provider'), onSwitchAccount: () => undefined, onKeepConfig: () => undefined })
      expect(markup).toContain('>已被接管<')
      expect(markup).toContain('正在使用 CC Switch 中选择的连接，未使用当前账号')
      // yoyo 2026-12-13「恢复按钮改」：客户找的是「改回来」，按钮就叫「一键恢复」，悬停说清会先备份。
      const button = buttonTag(markup, 'tool-claude-replace-cc-switch')
      expect(button).toContain('title="恢复为当前账号的设置，原设置将自动备份"')
      expect(markup).toContain('>一键恢复<')
      expect(markup).not.toContain('>别处的配置<')
      expect(markup).not.toContain('solov')
    })

    // yoyo 2026-12-13「接管页头」：卡片黄着时页头不能还说「均已配置」。
    it('says in the page header which tool CC Switch took over', () => {
      const markup = render({}, undefined, { snapshot: ccSwitchSnapshot('provider'), onSwitchAccount: () => undefined })
      expect(markup).toContain('Claude Code 已被 CC Switch 接管，请在下方卡片中处理。')
      expect(markup).not.toContain('已安装的工具均已配置')
    })

    it('lists a takeover and a key from elsewhere side by side in the page header', () => {
      const base = ccSwitchSnapshot('provider')
      const both = { ...base, config: { ...base.config, providers: { ...base.config.providers, codex: {
        ...providerConfig, matchesRelay: false, actualBaseUrl: 'https://api.other-relay.example/v1', baseUrl: 'https://api.other-relay.example/v1', configurationOwnership: 'unknown',
      } } } } as unknown as ToolboxSnapshot
      const markup = render({}, undefined, { snapshot: both, onSwitchAccount: () => undefined })
      expect(markup).toContain('Claude Code 已被 CC Switch 接管，Codex 未使用当前账号，请在下方卡片中处理。')
      // 别家地址的那张卡按钮照旧，不改成「一键恢复」。
      expect(markup).toContain('data-testid="tool-codex-use-account"')
    })

    it('warns that a proxy takeover only works while CC Switch is running', () => {
      const markup = render({}, undefined, { snapshot: ccSwitchSnapshot('proxy'), onSwitchAccount: () => undefined })
      expect(markup).toContain('关闭 CC Switch 后将无法使用')
    })

    it('does not second-guess a configuration the account already owns', () => {
      const markup = render({}, undefined, { snapshot: ccSwitchSnapshot('provider', { matchesRelay: true, actualBaseUrl: providerConfig.baseUrl, configurationOwnership: 'account' }), onSwitchAccount: () => undefined })
      expect(markup).not.toContain('CC Switch')
    })

    it('keeps the old neutral row when the host offers no switch action', () => {
      const markup = render({}, undefined, { snapshot: ccSwitchSnapshot('provider') })
      expect(markup).toContain('>已被接管<')
      expect(markup).not.toContain('data-testid="tool-claude-replace-cc-switch"')
    })

    // yoyo 2026-12-13「桌面端接管」：以前是绿色「已配置」写着别家的型号名，客户看不出被换过。
    describe('Claude Desktop switched to the profile CC Switch added', () => {
      const desktop = {
        tool: 'claudeDesktop', installed: true, version: '1.2.3', path: null, installDirectory: null, running: false,
        installSupported: true, launchSupported: true, detectionError: null, installHint: null,
        configured: false, configurationReady: true, model: 'claude-sonnet-other', configurationSource: 'other', configurationError: null, ccSwitchProfile: true,
      } as unknown as HomeProps['externalClients'][number]
      function desktopRow(markup: string): string {
        const start = markup.indexOf('data-testid="tool-row-claudeDesktop"')
        const next = markup.indexOf('data-testid="tool-row-', start + 1)
        expect(start, '没有渲染出 Claude Desktop 那一行').toBeGreaterThan(-1)
        return markup.slice(start, next < 0 ? undefined : next)
      }

      it('marks the card taken over and offers a one-click restore', () => {
        const markup = render({}, undefined, { externalClients: [desktop], onSwitchExternalSource: () => undefined, onKeepExternalConfig: () => undefined })
        const row = desktopRow(markup)
        expect(row).toContain('>已被接管<')
        expect(row).toContain('正在使用 CC Switch 中的设置，未使用当前账号')
        expect(row).not.toContain('claude-sonnet-other')
        expect(buttonTag(row, 'tool-claudeDesktop-replace-cc-switch')).toContain('title="恢复为当前账号的设置，原设置将自动备份"')
        expect(row).toContain('>一键恢复<')
        expect(row).not.toContain('data-testid="tool-claudeDesktop-primary"')
        expect(markup).toContain('Claude Desktop 已被 CC Switch 接管，请在下方卡片中处理。')
      })

      it('leaves the profile alone once the customer chose to keep it', () => {
        const markup = render({}, undefined, { externalClients: [desktop], onSwitchExternalSource: () => undefined, externalCcSwitchKept: true })
        const row = desktopRow(markup)
        expect(row).not.toContain('已被接管')
        expect(row).not.toContain('一键恢复')
        expect(markup).not.toContain('Claude Desktop 已被 CC Switch 接管')
      })

      it('does not call a profile the current account owns taken over', () => {
        const owned = { ...desktop, configured: true, configurationSource: 'xingmang' } as typeof desktop
        const markup = render({}, undefined, { externalClients: [owned], onSwitchExternalSource: () => undefined })
        expect(desktopRow(markup)).not.toContain('已被接管')
        expect(markup).not.toContain('CC Switch')
      })
    })
  })

  // 来源没确认的 Key（方案盘查 2026-09-25）：只分「不是当前账号的站」和「当前站上认不出
  // 是谁的」，不显示对方是谁；两种都给一颗写着账号名的「改用」。
  describe('a tool whose key the current account did not write', () => {
    function foreignSnapshot(extra: Record<string, unknown>): ToolboxSnapshot {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      return {
        ...base,
        config: { ...base.config, providers: { ...base.config.providers, claude: { ...providerConfig, configurationOwnership: 'unknown', ...extra } } },
      } as unknown as ToolboxSnapshot
    }

    it('says a key from another site is not the current account\'s and offers to switch by name', () => {
      const markup = render({}, undefined, { snapshot: foreignSnapshot({ matchesRelay: false, actualBaseUrl: 'https://elsewhere.example/v1' }), onSwitchAccount: () => undefined })
      expect(markup).toContain('>无法打开<')
      expect(markup).toContain('无法在此打开，改用当前账号后即可使用')
      expect(markup).toContain('data-testid="tool-claude-use-account"')
      expect(markup).not.toContain('elsewhere.example')
      expect(markup).not.toContain('>别处的配置<')
    })

    it('warns that a key on the current site may bill another account', () => {
      const markup = render({}, undefined, { snapshot: foreignSnapshot({}), onSwitchAccount: () => undefined })
      expect(markup).toContain('>密钥待确认<')
      expect(markup).toContain('用量可能计入其他账号')
      expect(markup).toContain('data-testid="tool-claude-use-account"')
    })

    it('leaves the switch button out when the host offers no switch action', () => {
      const markup = render({}, undefined, { snapshot: foreignSnapshot({ matchesRelay: false, actualBaseUrl: 'https://elsewhere.example/v1' }) })
      expect(markup).toContain('>无法打开<')
      expect(markup).not.toContain('data-testid="tool-claude-use-account"')
    })
  })

  // 开机账号恢复超过启动画面的等待上限时先进首页，这时读到的配置没有账号可比。
  // 恢复完补读之前，一行都不许说「配置已变更」或「正在使用其他来源的配置」。
  describe('while the account is still being restored at startup', () => {
    function pendingSnapshot(ownership: 'unknown' | 'changed', extra: Record<string, unknown> = {}): ToolboxSnapshot {
      const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
      const pending = { ...providerConfig, configurationOwnership: ownership, ...extra }
      return {
        ...base,
        config: { ownershipPending: true, providers: { claude: pending, codex: pending, grok: pending, gemini: { ...pending, authType: 'gemini-api-key' } } },
      } as unknown as ToolboxSnapshot
    }

    it.each(['unknown', 'changed'] as const)('shows a relay-matching %s configuration as ready, not as edited or third-party', (ownership) => {
      const markup = render({}, undefined, { snapshot: pendingSnapshot(ownership), onRewriteKey: () => undefined, onKeepConfig: () => undefined })
      expect(markup).not.toContain('配置已变更')
      expect(markup).not.toContain('>别处的配置<')
      expect(markup).not.toContain('不是当前账号的')
      expect(markup).not.toContain('rewrite-key')
      expect(markup).toContain('data-testid="tool-claude-source"')
    })

    it('still reports a configuration pointing somewhere else, which no account could claim', () => {
      const markup = render({}, undefined, { snapshot: pendingSnapshot('unknown', { matchesRelay: false, actualBaseUrl: 'https://elsewhere.example/v1' }) })
      expect(markup).toContain('>无法打开<')
    })

    it('goes back to the real verdict once the re-read config no longer carries the pending mark', () => {
      const base = pendingSnapshot('changed')
      const settled = { ...base, config: { ...base.config, ownershipPending: undefined } } as ToolboxSnapshot
      expect(render({}, undefined, { snapshot: settled })).toContain('配置已变更')
    })
  })
})

describe('renderer-v2 home manual desktop install on macOS', () => {
  const missingStatus = { installed: false, version: null, detectionFailed: false, uninstall: { available: false, reason: null, manualCommand: null } }
  /** 'external' 是主进程认不出芯片的那台 Mac；认得出的两种芯片都是 'managed'。 */
  function macSnapshot(codexDesktopInstall: 'managed' | 'external' = 'external'): ToolboxSnapshot {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    return {
      ...base,
      platform: {
        platform: 'macos', isMac: true, nodeRuntimeInstall: 'external', pythonRuntimeInstall: 'external',
        cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
        codexDesktop: { install: codexDesktopInstall, launch: true, uninstall: false, windowsStore: false },
      },
      system: { ...base.system, desktopApps: { codex: missingStatus } },
    } as unknown as ToolboxSnapshot
  }
  /** 只截某一行的主按钮：整页搜文案会被别的行顶掉，分不清改的是哪一颗。 */
  function rowButton(markup: string, tool: string): string {
    const index = markup.indexOf(`data-testid="tool-${tool}-primary"`)
    expect(index, `没有渲染出 ${tool} 那一行的主按钮`).toBeGreaterThan(-1)
    return markup.slice(markup.lastIndexOf('<button', index), markup.indexOf('</button>', index))
  }
  // WorkBuddy 星芒不装、不给下载（yoyo 2026-11-18「下线」），OpenCode 2026-12-06 下架，「安装指南」「暂不支持」
  // 这几颗按钮拿 Claude Desktop 验。
  function clientButton(markup: string): string {
    return rowButton(markup, 'claudeDesktop')
  }
  const macClient = {
    tool: 'claudeDesktop', installed: false, version: null, path: null, installDirectory: null, running: false,
    installSupported: false, launchSupported: false, detectionError: null,
    installHint: 'macOS 请先从客户端官网下载并将应用移入 Applications，然后重新检测',
  } as unknown as HomeProps['externalClients'][number]

  it('labels the Codex desktop button as a guide instead of promising an install', () => {
    // 主进程认不出芯片的 Mac 上这颗按钮点下去只能把人带到教程，写「安装」是假的（第七批 3）。
    const markup = render({}, undefined, { snapshot: macSnapshot() })
    expect(rowButton(markup, 'codexDesktop')).toContain('安装指南')
  })

  it('offers a real install of the Codex desktop app and Claude Desktop on a Mac the main process can install them on', () => {
    const claudeDesktop = { ...macClient, installSupported: true, installHint: null } as typeof macClient
    const markup = render({}, undefined, { snapshot: macSnapshot('managed'), externalClients: [claudeDesktop] })
    for (const tool of ['codexDesktop', 'claudeDesktop']) {
      const button = rowButton(markup, tool)
      expect(button, tool).toContain('安装')
      expect(button, tool).not.toContain('安装指南')
      expect(button, tool).not.toContain('disabled')
    }
  })

  // 这台 Mac 上没有可核对的官方包的（比如以管理员身份运行时），照旧带去教程。
  it('turns the dead 「暂不支持」 client button into a working guide link', () => {
    const markup = render({}, undefined, { snapshot: macSnapshot(), externalClients: [macClient] })
    const button = clientButton(markup)
    expect(button).toContain('安装指南')
    expect(button).not.toContain('disabled')
    expect(markup).not.toContain('暂不支持')
  })

  it('keeps 「暂不支持」 where no guide can help, such as Windows arm64', () => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const windows = {
      ...base,
      platform: {
        platform: 'windows', isMac: false, nodeRuntimeInstall: 'managed', pythonRuntimeInstall: 'managed',
        cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
        codexDesktop: { install: 'managed', launch: true, uninstall: true, windowsStore: true },
      },
    } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, {
      snapshot: windows,
      externalClients: [{ ...macClient, installHint: '当前处理器架构没有可用的官方 Windows 安装包' } as typeof macClient],
    })
    expect(clientButton(markup)).toContain('暂不支持')
    expect(markup).not.toContain('安装指南')
  })

  it('offers the official download page when Windows cannot install the client in one click', () => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const windows = {
      ...base,
      platform: {
        platform: 'windows', isMac: false, nodeRuntimeInstall: 'managed', pythonRuntimeInstall: 'managed',
        cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
        codexDesktop: { install: 'managed', launch: true, uninstall: true, windowsStore: true },
      },
    } as unknown as ToolboxSnapshot
    // 主进程给了官网地址、又装不了的那一行（以前是没有 winget 的 OpenCode；界面这边不看是哪一家）。
    const client = {
      ...macClient, installHint: '本机缺少系统自带的应用安装组件，无法一键安装；请点击「前往官网下载」，安装完成后返回重新检测',
      officialDownloadUrl: 'https://claude.com/download',
    } as typeof macClient
    const withDownload = render({}, undefined, { snapshot: windows, externalClients: [client], onOpenExternalDownload: () => undefined })
    expect(clientButton(withDownload)).toContain('前往官网下载')
    expect(clientButton(withDownload)).not.toContain('disabled')
    expect(withDownload).not.toContain('暂不支持')
    expect(withDownload).not.toMatch(/winget|ENOENT/i)
    // 没接下载入口的宿主仍是旧行为：点不动的「暂不支持」。
    expect(clientButton(render({}, undefined, { snapshot: windows, externalClients: [client] }))).toContain('暂不支持')
  })

  // yoyo 2026-11-18「改」「下线」「留着」：WorkBuddy 没装时卡片留着，只说装好后会自动连上，按钮是「重新检测」；
  // Windows、Mac、Windows ARM 上都一样，不再有「去官网下载」「安装指南」「暂不支持」。
  it.each([
    ['Windows', 'windows'],
    ['a Mac', 'macos'],
    ['Windows on ARM', 'windows-arm'],
  ] as const)('tells %s customers WorkBuddy connects itself once installed and offers a rescan, not a download', (_label, machine) => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const host = machine === 'macos' ? macSnapshot('managed') : {
      ...base,
      platform: {
        platform: 'windows', isMac: false, nodeRuntimeInstall: 'managed', pythonRuntimeInstall: 'managed',
        cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
        codexDesktop: { install: 'managed', launch: true, uninstall: true, windowsStore: true },
      },
    } as unknown as ToolboxSnapshot
    // 主进程现在给 WorkBuddy 的就是这样一行：不装、不给安装提示、不给下载页（external-client-runtime.ts 的 status）。
    const workbuddy = { ...macClient, tool: 'workbuddy', installHint: null, officialDownloadUrl: null } as typeof macClient
    const markup = render({}, undefined, { snapshot: host, externalClients: [workbuddy], onOpenExternalDownload: () => undefined })
    const button = rowButton(markup, 'workbuddy')
    expect(button).toContain('重新检测')
    expect(button).not.toContain('disabled')
    expect(markup).toContain('安装 WorkBuddy 后，星芒将自动关联当前账号')
    expect(markup).toContain('未安装')
    for (const gone of ['前往官网下载', '安装指南', '暂不支持', '办公助手，可以接当前账号的模型']) expect(markup, gone).not.toContain(gone)
  })
})

describe('renderer-v2 home balance for subscription customers', () => {
  const empty = { quota: 0, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7.3, displayAmount: 0 }
  // 不是今年的到期日会带上年份（D52）；这里只看措辞，用今年的日期。
  const endsAt = new Date(new Date().getFullYear(), 9, 3, 12).toISOString()
  const subscription = { name: '月卡', remainingUsd: 8, endsAt, expiringSoon: false, lowRemaining: false, subscriptionOnly: false }

  it('keeps the low-balance warning for wallet-only customers', () => {
    const markup = render({}, undefined, { balance: empty })
    expect(markup).toContain('data-testid="home-low-balance"')
    expect(markup).toContain('当前账号余额为 $0。使用此账号按余额计费时，请先充值。')
    expect(markup).not.toContain('余额只剩')
    expect(markup).not.toContain('home-subscription')
  })

  it('tells a brand-new account to top up first instead of saying the balance ran low', () => {
    expect(lowBalanceText(0)).toBe('当前账号余额为 $0。使用此账号按余额计费时，请先充值。')
    expect(lowBalanceText(3.456)).toBe('余额仅剩 $3.46，请及时充值。')
  })

  it('says how much the account owes once the last call took the balance below zero', () => {
    expect(lowBalanceText(-0.03)).toBe('当前账号已欠费 $0.03，请充值后继续使用')
    expect(lowBalanceText(-0.2)).toBe('当前账号已欠费 $0.20，请充值后继续使用')
    expect(lowBalanceText(-1234.5)).toBe('当前账号已欠费 $1,234.50，请充值后继续使用')
    // 不到半分钱的欠费，余额那格写 $0.00，这句也照 $0 说，不出「欠费 $0.00」。
    expect(lowBalanceText(-0.004)).toBe(lowBalanceText(0))
    expect(lowBalanceText(-0.004, true)).toBe(lowBalanceText(0, true))
    expect(lowBalanceText(0, true)).toBe('当前账号余额为 $0。请先重新检测工具线路，连接恢复后如需按余额计费再充值。')
    expect(lowBalanceText(-0.03, true)).toBe('当前账号已欠费 $0.03。请先重新检测工具线路，连接恢复后如需按余额计费再充值。')
    expect(homeMoneyNotice(-0.03, null, null)).toEqual({ text: '当前账号已欠费 $0.03，请充值后继续使用', renew: false })
  })

  it('writes the minus sign in front of the dollar sign on the balance card and keeps the notice in step', () => {
    const markup = render({}, undefined, { balance: { ...empty, quota: -15_000, displayAmount: -0.03 } })
    expect(markup).toMatch(/data-testid="home-balance"[^>]*><span class="xm-tabular-nums">-\$0\.03<\/span><\/strong>/)
    expect(markup).toContain('当前账号已欠费 $0.03，请充值后继续使用')
    expect(markup).not.toContain('$-0.03')
    expect(markup).not.toContain('当前账号余额是 $0')
  })

  it('does not tell a customer to top up while their subscription has not been read yet', () => {
    const markup = render({}, undefined, { balance: empty, subscriptionUnknown: true })
    expect(markup).not.toContain('home-low-balance')
    expect(markup).not.toContain('当前账号余额是 $0')
    expect(markup).not.toContain('tone-bad')
  })

  it('drops the empty-wallet warning and shows the subscription while one is usable', () => {
    const markup = render({}, undefined, { balance: empty, subscription })
    expect(markup).not.toContain('home-low-balance')
    expect(markup).toContain('另有月卡 $8.00，10月3日到期')
    expect(markup).not.toContain('tone-bad')
  })

  it('warns about renewal when the subscription is about to end and the wallet cannot take over', () => {
    const markup = render({}, undefined, { balance: empty, subscription: { ...subscription, expiringSoon: true } })
    expect(markup).toContain('订阅 10月3日到期，到期后将从余额扣费。')
    expect(markup).toContain('前往续费')
    expect(markup).not.toContain('home-low-balance')
  })
})

// 主路卡点 F4：首页上面说余额是 $0，下面工具卡和大卡却还是深色的「打开」。
describe('renderer-v2 home tool cards with an empty wallet', () => {
  const empty = { quota: 0, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7.3, displayAmount: 0 } as HomeProps['balance']
  const subscription = { name: '月卡', remainingUsd: 8, endsAt: '2026-11-03T00:00:00Z', expiringSoon: false, lowRemaining: false, subscriptionOnly: false }
  function toolRow(markup: string, tool: string): string {
    const start = markup.indexOf(`data-testid="tool-row-${tool}"`)
    const next = markup.indexOf('data-testid="tool-row-', start + 1)
    return start < 0 ? '' : markup.slice(start, next < 0 ? undefined : next)
  }
  function heroOf(markup: string): string {
    return markup.slice(markup.indexOf('data-testid="home-hero"'), markup.indexOf('data-testid="home-recent-card"'))
  }
  function buttonTag(markup: string, testId: string): string {
    const index = markup.indexOf(`data-testid="${testId}"`)
    return index < 0 ? '' : markup.slice(markup.lastIndexOf('<button', index), markup.indexOf('>', index) + 1)
  }
  function withConfig(provider: ProviderId, patch: Record<string, unknown>): ToolboxSnapshot {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    return { ...base, config: { ...base.config, providers: { ...base.config.providers, [provider]: { ...providerConfig, ...patch } } } } as unknown as ToolboxSnapshot
  }

  it('counts an empty wallet the same way as the $0 notice above the cards', () => {
    expect(homeWalletEmpty(0, null, true)).toBe(true)
    expect(homeWalletEmpty(-0.2, null, true)).toBe(true)
    expect(homeWalletEmpty(0.01, null, true)).toBe(false)
    // 余额还没读到、订阅还能用、账号不能在这里充值：都不算。
    expect(homeWalletEmpty(null, null, true)).toBe(false)
    expect(homeWalletEmpty(0, subscription, true)).toBe(false)
    expect(homeWalletEmpty(0, null, false)).toBe(false)
    // 订阅还没读到（刚登录、读失败）：不知道有没有订阅，也不算（F1）。
    expect(homeWalletEmpty(0, null, true, true)).toBe(false)
    expect(homeWalletEmpty(0, null, true, false)).toBe(true)
  })

  it('leaves the cards alone while it is not yet known whether the wallet is backed by a subscription', () => {
    const markup = render({}, undefined, { balance: empty, subscriptionUnknown: true })
    for (const tool of ['claude', 'codex', 'grok']) {
      const row = toolRow(markup, tool)
      expect(row, tool).not.toContain('余额为零')
      expect(row, tool).not.toContain(`data-testid="tool-${tool}-recharge"`)
    }
    expect(heroOf(markup)).not.toContain('余额为零')
    expect(markup).not.toContain('home-low-balance')
  })

  it('warns only for an account-owned Claude Desktop on a known empty wallet and keeps launch and source choices', () => {
    const connected = { tool: 'claudeDesktop', installed: true, version: '3.6556.2', launchSupported: true, running: false,
      configured: true, configurationSource: 'xingmang', configurationReady: true, model: 'claude-opus-5-5' } as HomeProps['externalClients'][number]
    const desktop = (overrides: Partial<HomeProps>) => toolRow(render({}, undefined, {
      externalClients: [connected], onSwitchExternalSource: () => undefined, balance: empty, ...overrides,
    }), 'claudeDesktop')
    const row = desktop({})
    expect(row).toContain('余额为零，可能无法回复')
    expect(row).toContain('claude-opus-5-5')
    expect(row).toContain('data-testid="tool-claudeDesktop-source"')
    expect(row).toContain('data-testid="tool-claudeDesktop-primary"')
    expect(desktop({ subscription })).not.toContain('余额为零')
    expect(desktop({ subscriptionUnknown: true })).not.toContain('余额为零')
    expect(desktop({ supportsBilling: false })).not.toContain('余额为零')
    for (const officialAccount of [true, false]) {
      expect(desktop({ externalClients: [{ ...connected, configured: false, configurationSource: 'other', officialAccount }] })).not.toContain('余额为零')
    }
    const pending = desktop({ externalClients: [{ ...connected, running: true, keyPending: true }] })
    expect(pending).toContain('完全退出后将自动更换为新密钥')
    expect(pending).not.toContain('余额为零')
  })

  it('turns every card on the current account into 余额为零 with 前往充值 as its button', () => {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const withDesktop = { ...base, platform: { ...base.platform, platform: 'windows', codexDesktop: { install: 'managed', launch: true, uninstall: true } } } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, { balance: empty, snapshot: withDesktop })
    for (const tool of ['claude', 'codex', 'codexDesktop', 'grok']) {
      const row = toolRow(markup, tool)
      expect(row, tool).toContain('>余额为零<')
      expect(row, tool).toContain('xm-tone-bad')
      expect(row, tool).toMatch(new RegExp(`data-testid="tool-${tool}-recharge"[^>]*>(?:<[^>]+>)*前往充值`))
      expect(buttonTag(row, `tool-${tool}-recharge`), tool).toContain('xm-btn-primary')
      // 「打开」挪进「…」第一项，卡底下只留一颗按钮，不挤掉角标。
      expect(row, tool).not.toContain(`data-testid="tool-${tool}-primary"`)
      expect(row, tool).not.toContain(`data-testid="tool-${tool}-source"`)
    }
    expect(markup).toContain('data-testid="home-low-balance"')
  })

  it('makes 前往充值 the main button on the big card and keeps 打开 next to it', () => {
    const hero = heroOf(render({}, undefined, { balance: empty }))
    expect(hero).toContain('余额为零')
    expect(hero.indexOf('data-testid="home-hero-recharge"')).toBeGreaterThan(-1)
    expect(hero.indexOf('data-testid="home-hero-recharge"')).toBeLessThan(hero.indexOf('data-testid="home-hero-open"'))
    expect(buttonTag(hero, 'home-hero-recharge')).toContain('xm-btn-primary')
    expect(buttonTag(hero, 'home-hero-open')).toContain('xm-btn-secondary')
    expect(buttonTag(hero, 'home-hero-open')).not.toContain('disabled')
    expect(hero).toMatch(/data-testid="home-hero-open"[^>]*>(?:<[^>]+>)*打开 Claude Code/)
    expect(hero).toContain('data-testid="home-hero-pick-folder"')
  })

  it('leaves the cards alone while there is money, a usable subscription, no in-app billing or no balance yet', () => {
    const cases: Array<Partial<HomeProps>> = [
      { balance: { ...empty!, quota: 5_000, displayAmount: 0.01 } },
      { balance: empty, subscription },
      { balance: empty, supportsBilling: false },
      { balance: null },
    ]
    for (const overrides of cases) {
      const markup = render({}, undefined, overrides)
      const row = toolRow(markup, 'claude')
      expect(row).not.toContain('余额为零')
      expect(row).not.toContain('data-testid="tool-claude-recharge"')
      expect(buttonTag(row, 'tool-claude-primary')).toContain('xm-btn-primary')
      expect(buttonTag(heroOf(markup), 'home-hero-open')).toContain('xm-btn-primary')
      expect(markup).not.toContain('data-testid="home-hero-recharge"')
    }
  })

  it('does not touch tools that spend somebody else\'s money', () => {
    const official = render({}, undefined, { balance: empty, snapshot: withConfig('claude', { hasApiKey: false, matchesRelay: false, actualBaseUrl: '', configurationOwnership: 'missing' }) })
    expect(toolRow(official, 'claude')).toContain('官方账号')
    expect(toolRow(official, 'claude')).not.toContain('余额为零')
    expect(toolRow(official, 'claude')).toContain('data-testid="tool-claude-primary"')
    expect(heroOf(official)).not.toContain('data-testid="home-hero-recharge"')
    const manual = render({}, undefined, { balance: empty, snapshot: withConfig('grok', { configurationOwnership: 'manual' }) })
    expect(toolRow(manual, 'grok')).not.toContain('余额为零')
    expect(toolRow(manual, 'grok')).toContain('data-testid="tool-grok-primary"')
    // 同一屏上连着当前账号的照样换。
    expect(toolRow(manual, 'claude')).toContain('data-testid="tool-claude-recharge"')
  })

  it('keeps the problem a card already shows ahead of the empty wallet', () => {
    const changed = render({}, undefined, { balance: empty, onRewriteKey: () => undefined, snapshot: withConfig('claude', { configurationOwnership: 'changed', configurationAccountMatched: false }) })
    const row = toolRow(changed, 'claude')
    expect(row).toContain('配置已变更')
    expect(row).toContain('data-testid="tool-claude-rewrite-key"')
    expect(row).not.toContain('余额为零')
  })

  it('shows 打开中 instead of 前往充值 while the tool is being opened from the menu', () => {
    const row = toolRow(render({ 'launch:claude': { label: '正在打开工具', log: [] } }, undefined, { balance: empty }), 'claude')
    expect(row).not.toContain('data-testid="tool-claude-recharge"')
    expect(row).toMatch(/data-testid="tool-claude-primary"[^>]*>(?:<[^>]+>)*打开中/)
  })
})

describe('renderer-v2 home runtime card', () => {
  function withNpm(npm: Record<string, unknown>): ToolboxSnapshot {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    return { ...base, system: { ...base.system, runtime: { ...base.system.runtime, npm } } } as unknown as ToolboxSnapshot
  }

  it('does not list npm as its own row', () => {
    const markup = render({})
    expect(markup).toContain('data-testid="home-runtime-row-node"')
    expect(markup).not.toContain('data-testid="home-runtime-row-npm"')
    expect(markup).not.toContain('<strong>npm</strong>')
  })

  it('says on the Node.js row when the part that installs tools is missing', () => {
    const markup = render({}, undefined, { snapshot: withNpm({ installed: false, version: null, detectionFailed: false }) })
    expect(markup).toContain('22.0.0 · 缺少安装组件，请重新安装 Node.js')
  })

  it('stays quiet when the check itself failed rather than the part being missing', () => {
    const markup = render({}, undefined, { snapshot: withNpm({ installed: false, version: null, detectionFailed: true }) })
    expect(markup).not.toContain('少了装工具用的组件')
  })
})

/**
 * 第二十七批 B（A014 截图）：只装了 Codex 桌面端的客户。桌面端自带运行环境，Node.js 和 Python、Git
 * 一样只是可选；缺 Git 那段讲的是 Claude Code。装了或正在装命令行工具时照旧。
 */
describe('renderer-v2 home runtime card when only the Codex desktop app is in use', () => {
  const missing = { installed: false, version: null, detectionFailed: false }
  const notInstalled = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
  const optionalElevation = 'Node.js 是命令行工具所需的运行环境，安装工具时将自动准备，通常无需单独操作。准备时 Windows 将弹出授权窗口，请选择「是」；如本机登录的是普通账号，请先使用管理员账号登录 Windows 完成 Node.js 的安装。'
  const requiredElevation = '此步骤需要管理员授权：准备 Node.js 时 Windows 将弹出授权窗口，请选择「是」以完成 Node.js 的安装。如本机登录的是普通账号，请先使用管理员账号登录 Windows 完成 Node.js 的安装，安装后本机所有 Windows 账号均可使用。'

  function machine(platform: 'windows' | 'macos', clis: Record<string, unknown> = {}): ToolboxSnapshot {
    const base = snapshot({ claude: notInstalled, codex: notInstalled, grok: notInstalled, gemini: notInstalled, ...clis })
    return {
      ...base,
      platform: {
        ...base.platform, platform, nodeRuntimeInstall: 'managed', pythonRuntimeInstall: platform === 'windows' ? 'managed' : 'external',
        cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
        codexDesktop: { launch: true, install: platform === 'windows' ? 'managed' : 'external' },
      },
      system: { ...base.system, runtime: { node: missing, npm: missing, python: missing, git: missing } },
    } as unknown as ToolboxSnapshot
  }

  function opening(markup: string, testId: string, close: string): string {
    const at = markup.indexOf(`data-testid="${testId}"`)
    if (at < 0) return ''
    const start = markup.lastIndexOf('<', at)
    return markup.slice(start, markup.indexOf(close, at))
  }

  it('shows Node.js as optional and drops the Claude Code Git paragraph on a Windows desktop-only machine', () => {
    const markup = render({}, undefined, { snapshot: machine('windows') })
    const node = opening(markup, 'home-runtime-row-node', '</div>')
    expect(node).toContain('可选 · 未安装')
    expect(node).not.toContain('is-warn')
    expect(markup).not.toContain('data-testid="home-runtime-git-hint"')
    expect(markup).not.toContain('Claude Code 的部分功能')
    const elevation = opening(markup, 'home-runtime-node-elevation', '</p>')
    expect(elevation).toContain('is-quiet')
    expect(elevation).toContain(optionalElevation)
    expect(markup).not.toContain('此步骤需要管理员授权')
    // 按钮一颗不少：想先准备好的照样能点。
    expect(markup).toContain('data-testid="home-runtime-node"')
    expect(markup).toContain('data-testid="home-runtime-python"')
    expect(markup).toContain('data-testid="home-runtime-git"')
  })

  it('keeps saying Node.js needs no separate click when the app already runs with administrator rights', () => {
    // 已知19：不弹授权窗口，只去掉弹窗那半句。
    const base = machine('windows')
    const elevated = { ...base, platform: { ...base.platform, processElevated: true } } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, { snapshot: elevated })
    const elevation = opening(markup, 'home-runtime-node-elevation', '</p>')
    expect(elevation).toContain('is-quiet')
    expect(elevation).toContain('Node.js 是命令行工具所需的运行环境，安装工具时将自动准备，通常无需单独操作。')
    expect(markup).not.toContain('授权窗口')
    expect(markup).not.toContain('管理员授权')
  })

  it('keeps the warning and names the step by the home button once Claude Code is installed', () => {
    const markup = render({}, undefined, { snapshot: machine('windows', { claude: cliStatus }) })
    const node = opening(markup, 'home-runtime-row-node', '</div>')
    expect(node).toContain('未安装')
    expect(node).not.toContain('可选')
    expect(node).toContain('is-warn')
    expect(markup).toContain('data-testid="home-runtime-git-hint"')
    expect(markup).toContain('Claude Code 的部分功能')
    const elevation = opening(markup, 'home-runtime-node-elevation', '</p>')
    expect(elevation).not.toContain('is-quiet')
    expect(elevation).toContain(requiredElevation)
    expect(markup).not.toContain('点「安装」后')
  })

  it('treats a tool that is still installing as in use, so the UAC sentence is orange when the prompt is about to appear', () => {
    const job = { label: '正在准备 Node.js 运行环境（1/2）', log: [] } as unknown as ToolJob
    const markup = render({ claude: job }, undefined, { snapshot: machine('windows') })
    expect(opening(markup, 'home-runtime-row-node', '</div>')).toContain('is-warn')
    const elevation = opening(markup, 'home-runtime-node-elevation', '</p>')
    expect(elevation).not.toContain('is-quiet')
    expect(elevation).toContain(requiredElevation)
    expect(markup).toContain('data-testid="home-runtime-git-hint"')
  })

  it('keeps the Git paragraph for Claude Code only, but still warns about Node.js for any other command-line tool', () => {
    const markup = render({}, undefined, { snapshot: machine('windows', { codex: cliStatus }) })
    expect(opening(markup, 'home-runtime-row-node', '</div>')).toContain('is-warn')
    expect(opening(markup, 'home-runtime-node-elevation', '</p>')).toContain(requiredElevation)
    expect(markup).not.toContain('data-testid="home-runtime-git-hint"')
  })

  it('does not take a failed probe for an uninstalled tool (A4)', () => {
    const failed = { ...notInstalled, detectionFailed: true, detectionError: '本地探针暂时不可用' }
    const markup = render({}, undefined, { snapshot: machine('windows', { claude: failed }) })
    expect(opening(markup, 'home-runtime-row-node', '</div>')).toContain('is-warn')
    expect(markup).toContain('data-testid="home-runtime-git-hint"')
  })

  describe('drawing notice that asks for the runtime', () => {
    const drawing = 'images 尚未安装到 AI 工具：本机缺少运行环境。请在首页「运行环境」中完成安装后，点击「重新同步」。'
    function bootstrap(overrides: Partial<AccountBootstrapResult> = {}): NonNullable<HomeProps['bootstrap']> {
      return {
        phase: 'verifying', label: 'Key 同步完成', percent: 100, scope: 'scope',
        result: { readyKeys: [], configured: [], failed: [], skipped: [], warnings: [], networkBlocked: false, drawingNeedsNode: drawing, ...overrides },
      }
    }

    // yoyo 10-8（A014）：黄条说缺运行环境，Node.js 那一行却写「可选」「一般不用单独点」，客户不知道装不装。
    it('stays off the banner while Node.js reads optional', () => {
      for (const platform of ['windows', 'macos'] as const) {
        const markup = render({}, undefined, { snapshot: machine(platform), bootstrap: bootstrap(), onBootstrapRetry: () => undefined })
        expect(opening(markup, 'home-runtime-row-node', '</div>')).toContain('可选 · 未安装')
        expect(markup).not.toContain(drawing)
        expect(markup).not.toContain('账号 Key 已同步')
        expect(markup).not.toContain('>重新同步<')
      }
    })

    it('keeps the other warnings and lets a finished key write fold away on its own', () => {
      const markup = render({}, undefined, {
        snapshot: machine('windows'),
        bootstrap: bootstrap({ warnings: ['本机加密缓存：fixture'] }),
        onBootstrapRetry: () => undefined,
      })
      expect(markup).toContain('本机加密缓存：fixture')
      expect(markup).not.toContain(drawing)
      expect(bootstrapNoticeExpiresAt({ ...bootstrap({ configured: ['claude'] }), finishedAt: 1_000 })).not.toBeNull()
    })

    it('comes back with Node.js marked missing once a command-line tool is installed', () => {
      const markup = render({}, undefined, { snapshot: machine('windows', { grok: cliStatus }), bootstrap: bootstrap(), onBootstrapRetry: () => undefined })
      expect(opening(markup, 'home-runtime-row-node', '</div>')).toContain('is-warn')
      expect(markup).toContain(drawing)
      expect(markup).toContain('>重新同步<')
    })

    it('does not take a failed probe for an uninstalled tool (A4)', () => {
      const failed = { ...notInstalled, detectionFailed: true, detectionError: '本地探针暂时不可用' }
      const markup = render({}, undefined, { snapshot: machine('windows', { claude: failed }), bootstrap: bootstrap() })
      expect(markup).toContain(drawing)
    })

    // 装命令行工具时星芒顺带准备 Node.js，装完那一轮同步把画图接上；中途冒出「还缺运行环境」是假话。
    it('does not show up halfway through installing a tool', () => {
      const job = { label: '正在准备 Node.js 运行环境（1/2）', log: [] } as unknown as ToolJob
      const markup = render({ claude: job }, undefined, { snapshot: machine('windows'), bootstrap: bootstrap() })
      expect(markup).not.toContain(drawing)
    })
  })

  it('greys out the Mac Node.js paragraph without changing a word when nothing needs it', () => {
    const quiet = render({}, undefined, { snapshot: machine('macos') })
    const managed = opening(quiet, 'home-runtime-node-managed', '</p>')
    expect(managed).toContain('is-quiet')
    expect(managed).toContain('此 Mac 尚未安装 Node.js')
    expect(opening(quiet, 'home-runtime-row-node', '</div>')).toContain('可选 · 未安装')
    expect(quiet).not.toContain('data-testid="home-runtime-git-hint"')
    expect(quiet).not.toContain('data-testid="home-runtime-node-elevation"')

    const inUse = render({}, undefined, { snapshot: machine('macos', { claude: cliStatus }) })
    const warned = opening(inUse, 'home-runtime-node-managed', '</p>')
    expect(warned).not.toContain('is-quiet')
    expect(warned).toContain('此 Mac 尚未安装 Node.js')
    expect(inUse).toContain('data-testid="home-runtime-git-hint"')
  })
})

describe('Home balance card while a saved login is being restored', () => {
  it('does not ask the user to sign in when the login is still on this computer', () => {
    // 开机恢复联不上时登录还在，「登录后查看用量」会让人以为掉线了要重新登录。
    const restoring = render({}, undefined, { accountRestoring: true })
    expect(restoring).toContain('登录恢复后自动显示用量')
    expect(restoring).not.toContain('登录后查看用量')
    expect(render({})).toContain('登录后查看用量')
  })
})

describe('Home sections and balance labels', () => {
  function section(markup: string, testId: string): string {
    const at = markup.indexOf(`data-testid="${testId}"`)
    if (at < 0) return ''
    return markup.slice(markup.lastIndexOf('<', at), markup.indexOf('</section>', at))
  }

  it('keeps a tool whose detection failed among the tool cards and says how many were not detected', () => {
    // 主进程探测失败时回的就是 installed:false + detectionFailed（buildToolStatusFromSettled）。
    const failed = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null, detectionFailed: true, detectionError: '命令入口无法安全执行' }
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: failed, gemini: cliStatus })
    const platform = { ...base.platform, cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' } }
    const markup = render({}, undefined, { snapshot: { ...base, platform } as ToolboxSnapshot })
    // v4 只有一组「工具」卡片（装没装都在里面），卡片本身也是 section，这里从卡片区往后找。
    expect(section(markup, 'home-your-tools')).toMatch(/已安装 \d+ 个 · 1 个检测失败/)
    expect(markup.slice(markup.indexOf('data-testid="home-tools"'))).toContain('data-testid="tool-row-grok"')
    expect(markup).not.toContain('data-testid="home-available"')
  })

  // D12：下面卡片红着「检测失败」，页头不能还说「都配好了」或「还没装工具」。
  it('tells the header how many tools were not detected instead of saying everything is set up', () => {
    const failed = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null, detectionFailed: true, detectionError: '命令入口无法安全执行' }
    function withFailures(clis: Record<string, unknown>): string {
      const base = snapshot(clis)
      const platform = { ...base.platform, cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' } }
      return render({}, undefined, { snapshot: { ...base, platform } as ToolboxSnapshot })
    }
    expect(withFailures({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })).toContain('已安装的工具均已配置')
    // 页头不替运行环境打包票：好不好看状态栏和「检查」页（yoyo 2026-11-26「页头不提环境」）。
    expect(withFailures({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })).not.toContain('运行环境正常')
    const one = withFailures({ claude: cliStatus, codex: cliStatus, grok: failed, gemini: cliStatus })
    expect(one).toContain('1 个工具检测失败，请点击卡片上的「重新检测」。')
    expect(one).not.toContain('已安装的工具均已配置')
    const all = withFailures({ claude: failed, codex: failed, grok: failed, gemini: failed })
    expect(all).toContain('3 个工具检测失败，请点击卡片上的「重新检测」。')
    expect(all).not.toContain('尚未安装工具，请从下方选择。')
  })

  it('says what the balance card is waiting for instead of claiming nothing was read', () => {
    const account = { id: 7, username: 'peaker', displayName: 'peaker', group: 'default', quota: 0, usedQuota: 0, requestCount: 0 } as unknown as HomeProps['account']
    const reading = render({}, undefined, { account })
    expect(section(reading, 'home-balance')).toContain('—')
    expect(reading).toContain('正在读取余额')
    expect(reading).not.toContain('暂未获取')
    expect(render({}, undefined, { accountRestoring: true })).toContain('正在恢复登录')
  })
})

// v0.1.31 的旧界面在 Codex 卡片上挂过「套餐 Plus」「续期 4天后」，重做新界面后只剩「官方账号」。
describe('renderer-v2 home official ChatGPT plan', () => {
  function officialSnapshot(codex: Record<string, unknown>): ToolboxSnapshot {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    return {
      ...base,
      platform: { ...base.platform, codexDesktop: { ...base.platform.codexDesktop, launch: true, install: 'managed' } },
      config: {
        ...base.config,
        providers: { ...base.config.providers, codex: { ...providerConfig, hasApiKey: false, matchesRelay: false, actualBaseUrl: '', configurationOwnership: 'missing', codexAuthMode: 'chatgpt', ...codex } },
      },
    } as unknown as ToolboxSnapshot
  }
  function toolRow(markup: string, tool: string): string {
    const start = markup.indexOf(`data-testid="tool-row-${tool}"`)
    const next = markup.indexOf('data-testid="tool-row-', start + 1)
    return start < 0 ? '' : markup.slice(start, next < 0 ? undefined : next)
  }

  it('puts the plan and the renewal on both Codex rows', () => {
    const renewsAt = new Date(Date.now() + 4 * 86_400_000 + 3_600_000)
    const markup = render({}, undefined, { snapshot: officialSnapshot({ officialAccountPlan: 'Plus', officialAccountRenewsAt: renewsAt.toISOString() }) })
    const date = `${renewsAt.getFullYear()}年${renewsAt.getMonth() + 1}月${renewsAt.getDate()}日续期`
    for (const tool of ['codex', 'codexDesktop']) {
      const row = toolRow(markup, tool)
      expect(row, tool).toContain('官方账号 · Plus · 4天后续期')
      expect(row, tool).toContain(date)
    }
  })

  it('keeps the plain wording when the plan was not read', () => {
    const markup = render({}, undefined, { snapshot: officialSnapshot({ officialAccountPlan: null, officialAccountRenewsAt: null }) })
    const row = toolRow(markup, 'codex')
    expect(row).toContain('官方账号')
    expect(row).not.toContain('续期')
  })
})

// v4 首页（批 04）：顶部大卡、余额卡、提示区最多两条。
describe('renderer-v2 home v4 top cards', () => {
  const account = { userId: 7, username: 'fixture-user', group: 'default', role: 1, quota: 0, usedQuota: 0 } as HomeProps['account']
  const scope = 'xm-account:7'
  function balance(dollars: number) {
    return { quota: dollars * 500_000, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7.3, displayAmount: dollars } as HomeProps['balance']
  }
  /** 平台那一块照真快照写全：没装的工具要看它归谁装。 */
  function managed(clis: Record<string, unknown>): ToolboxSnapshot {
    const base = snapshot(clis)
    return { ...base, platform: { ...base.platform, platform: 'windows', cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
      codexDesktop: { install: 'managed', launch: true, uninstall: true } } } as unknown as ToolboxSnapshot
  }
  function api(weekUsd: number | null, days?: number[]): ToolsApi {
    const start = new Date(2026, 9, 9).getTime()
    return {
      peekBalanceUsage: () => weekUsd === null ? null : { monthQuota: weekUsd * 500_000, weekQuota: weekUsd * 500_000 },
      peekWeekSpend: () => days ? { scope, days: days.map((usd, index) => ({ start: start + index * 86_400_000, end: start + (index + 1) * 86_400_000 - 1000, quota: usd * 500_000 })) } : null,
    } as unknown as ToolsApi
  }

  it('warns about money only when the recent usage will not last a week', () => {
    expect(homeMoneyNotice(3, null, { usableUsd: 3, days: 2, low: true })).toEqual({ text: '余额仅剩 $3.00，按近期用量预计可用 2 天。用尽后工具将暂停使用', renew: false })
    expect(homeMoneyNotice(3, null, { usableUsd: 3, days: 30, low: false })).toBeNull()
    // 算不出用量时照旧按 $5 报。
    expect(homeMoneyNotice(3, null, { usableUsd: 3, days: null, low: true })).toEqual({ text: lowBalanceText(3), renew: false })
    expect(homeMoneyNotice(0, null, null)).toEqual({ text: lowBalanceText(0), renew: false })
    expect(homeMoneyNotice(null, null, null)).toBeNull()
  })

  it('says nothing about money until it knows whether there is a subscription', () => {
    expect(homeMoneyNotice(0, null, { usableUsd: null, days: null, low: false }, true)).toBeNull()
    expect(homeMoneyNotice(3, null, { usableUsd: null, days: null, low: false }, true)).toBeNull()
    // 读到了、确实没有订阅：$0 那句照旧。
    expect(homeMoneyNotice(0, null, null, false)).toEqual({ text: lowBalanceText(0), renew: false })
  })

  it('draws no day count and no warning on the balance card while the subscription is unread', () => {
    const markup = render({}, undefined, { account, accountScope: scope, balance: balance(0), api: api(14), subscriptionUnknown: true })
    expect(markup).toContain('data-testid="home-balance"><span class="xm-tabular-nums">$0.00</span></strong>')
    expect(markup).not.toContain('data-testid="home-balance-days"')
    expect(markup).not.toContain('data-testid="home-low-balance"')
    expect(markup).not.toContain('余额已用尽')
  })

  it('counts the subscription in the money that is left, by how it is billed', () => {
    const subscription = { name: '月卡', remainingUsd: 2, endsAt: '2026-11-03T00:00:00Z', expiringSoon: false, lowRemaining: true, subscriptionOnly: false }
    expect(homeMoneyNotice(1, subscription, { usableUsd: 3, days: 1, low: true })?.text).toBe('余额与订阅额度合计仅剩 $3.00，按近期用量预计可用 1 天。用尽后工具将暂停使用')
    expect(homeMoneyNotice(100, { ...subscription, walletFirst: true }, { usableUsd: 102, days: null, low: false })).toBeNull()
    const only = { ...subscription, subscriptionOnly: true }
    expect(homeMoneyNotice(1, only, { usableUsd: 2, days: 0, low: true })).toEqual({ text: '月卡仅剩 $2.00，按近期用量预计不足 1 天。用尽后工具将暂停使用', renew: true })
  })

  it('does not nag every afternoon about a subscription quota that comes back tomorrow (F2)', () => {
    const daily = { name: '日卡', remainingUsd: 2, endsAt: new Date(Date.now() + 30 * 86400000).toISOString(), expiringSoon: false, lowRemaining: true, subscriptionOnly: false, resetsAt: new Date(Date.now() + 86400000).toISOString() }
    for (const subscription of [daily, { ...daily, subscriptionOnly: true }]) {
      const markup = render({}, undefined, { account, accountScope: scope, balance: balance(0), api: api(56), subscription })
      expect(markup).not.toContain('data-testid="home-low-balance"')
      expect(markup).not.toContain('data-testid="home-subscription-warning"')
      expect(markup).not.toContain('data-testid="home-balance-days"')
      expect(markup).not.toContain('class="is-warn" data-testid="home-balance"')
      expect(markup).toContain('data-testid="home-subscription"')
    }
    // 快到期的照旧提醒。
    expect(homeMoneyNotice(1, { ...daily, expiringSoon: true }, buildBalanceRunway({ walletUsd: 1, subscription: { ...daily, expiringSoon: true }, weekUsageUsd: 56 }))?.renew).toBe(true)
  })

  it('shows the balance, how many days it lasts and one bar per day of the last week', () => {
    const markup = render({}, undefined, { account, accountScope: scope, balance: balance(21), supportsUsageTrend: true, api: api(14, [1, 2, 0, 3, 2, 4, 2]) })
    expect(markup).toContain('data-testid="home-balance"><span class="xm-tabular-nums">$21.00</span></strong>')
    expect(markup).toContain('按近期用量预计可用 10 天')
    expect(markup).toContain('近 7 天花费')
    expect(markup).toContain('<b>$14.00</b>')
    expect(markup.match(/class="v2-home-week-day/g)).toHaveLength(7)
    expect(markup).toContain('最多的一天 $4.00，今天到现在 $2.00')
    expect(markup).toContain('<span>今天</span>')
    expect(markup).not.toContain('data-testid="home-low-balance"')
  })

  it('does not present the rolling estimate as a local calendar total while a day is missing', () => {
    const markup = render({}, undefined, { account, accountScope: scope, balance: balance(21), supportsUsageTrend: true, api: api(14) })
    expect(markup).toContain('按近期用量预计可用')
    expect(markup).not.toContain('data-testid="home-week-spend"')
  })

  it('keeps the week total but draws no bars for an account that cannot read daily spend', () => {
    const markup = render({}, undefined, { account, accountScope: scope, balance: balance(21), supportsUsageTrend: false, api: api(14, [1, 2, 0, 3, 2, 4, 2]) })
    expect(markup).toContain('<b>$14.00</b>')
    expect(markup).not.toContain('v2-home-week-bars')
  })

  it('warns on the home page when the balance runs out within a week', () => {
    const markup = render({}, undefined, { account, accountScope: scope, balance: balance(3), api: api(14) })
    expect(markup).toContain('data-testid="home-low-balance"')
    expect(markup).toContain('余额仅剩 $3.00，按近期用量预计可用 1 天。用尽后工具将暂停使用')
    expect(markup).toContain('>前往充值<')
  })

  it('shows at most two of the passing notices, but every error that needs the customer', () => {
    const markup = render({}, undefined, {
      account, accountScope: scope, balance: balance(0), api: api(null),
      bootstrap: { phase: 'syncing', label: '正在同步账号专属密钥', percent: 15, scope: 'scope' },
      toolRouteStatus: { serverSwitching: true, hijack: { id: Date.now() } },
    })
    expect(markup).toContain('data-testid="home-bootstrap-progress"')
    expect(markup).toContain('data-testid="home-low-balance"')
    expect(markup).not.toContain('data-testid="home-route-server-switching"')
    expect(markup).not.toContain('data-testid="home-route-hijack"')
    const errors = render({}, undefined, {
      error: '检测没有完成', externalError: '读不到', failures: configFailure, snapshot: unreadableConfig(),
      toolRouteStatus: { outage: { id: Date.now(), reason: 'reset', appReachable: true } },
      bootstrap: { phase: 'syncing', label: 'Key 初始化没有完成', percent: 100, scope: 'scope', error: '星芒账号已变化，已停止本次密钥配置' },
    })
    expect(errors.match(/role="alert"/g)?.length ?? 0).toBeGreaterThanOrEqual(5)
  })

  it('puts the first installed command-line tool on the big card with its shortcut', () => {
    const markup = render({})
    const hero = markup.slice(markup.indexOf('data-testid="home-hero"'), markup.indexOf('data-testid="home-recent-card"'))
    expect(hero).toContain('<h2>Claude Code</h2>')
    expect(hero).toMatch(/data-testid="home-hero-open"[^>]*>(?:<[^>]+>)*打开 Claude Code/)
    expect(hero).toContain('Ctrl 1')
    expect(hero).toContain('data-testid="home-hero-pick-folder"')
  })

  it('offers to install the recommended tool on the big card when no tool is installed, or picks the installed desktop tool', () => {
    const missing = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
    const desktopOnly = render({}, undefined, { snapshot: managed({ claude: missing, codex: missing, grok: missing, gemini: missing }) })
    expect(desktopOnly).toContain('<h2>Codex 桌面端</h2>')
    const base = managed({ claude: missing, codex: missing, grok: missing, gemini: missing })
    const allMissing = { ...base, system: { ...base.system, desktopApps: { codex: { ...missing, appVersion: null } } } } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, { snapshot: allMissing })
    expect(markup).toContain('data-testid="home-setup"')
    expect(markup).toContain('未安装。安装后可在此一键打开')
    expect(markup).toMatch(/data-testid="home-hero-install"[^>]*>(?:<[^>]+>)*安装 Codex 桌面端/)
  })

  it('groups installed tools first and missing tools under available section while preserving vendor order', () => {
    const claudeDesktop = {
      tool: 'claudeDesktop', installed: false, version: null, path: null, installDirectory: null, running: false,
      installSupported: true, launchSupported: false, detectionError: null, installHint: null,
    } as unknown as HomeProps['externalClients'][number]
    const markup = render({}, undefined, { snapshot: managed({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus }), externalClients: [claudeDesktop] })
    const order = [...markup.matchAll(/data-testid="tool-row-([a-zA-Z]+)"/g)].map((match) => match[1])
    expect(order).toEqual(['claude', 'codex', 'codexDesktop', 'grok', 'claudeDesktop'])
    expect(markup).toContain('data-testid="home-tools-installed"')
    expect(markup).toContain('data-testid="home-tools-available"')
    expect(markup).toContain('data-testid="home-tools-request"')
  })

  it('sends the last tool card to the addresses for other apps once there is a key page to send it to', () => {
    expect(homeToolRequest(true, true)).toEqual({ page: 'account', section: 'other-apps', text: '查看如何在其他软件中使用' })
    for (const [signedIn, supportsKeys] of [[true, false], [true, undefined], [false, true]] as const)
      expect(homeToolRequest(signedIn, supportsKeys)).toEqual({ page: 'feedback', section: 'form', text: '提交接入需求' })
    const account = { userId: 7, username: 'fixture' } as unknown as HomeProps['account']
    expect(render({}, undefined, { account, supportsKeys: true })).toMatch(/data-testid="home-tools-request"[^>]*>(?:<[^>]+>)*没有找到需要的工具？<\/b><span>查看如何在其他软件中使用<\/span>/)
    expect(render({}, undefined, { account })).toContain('<span>提交接入需求</span>')
  })

  it('says why the last install did not finish and offers to try again', () => {
    const missing = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
    const markup = render({}, undefined, {
      snapshot: managed({ claude: cliStatus, codex: cliStatus, grok: missing, gemini: cliStatus }),
      installFailures: { grok: { reason: '下载超时。' } } as HomeProps['installFailures'], onShowInstallFailure: () => undefined,
    })
    expect(markup).toContain('安装失败：下载超时，已还原')
    expect(markup).toMatch(/data-testid="tool-grok-primary"[^>]*>(?:<[^>]+>)*重试/)
    expect(markup).toContain('data-testid="tool-grok-why"')
  })
})

describe('renderer-v2 home desktop app updates on macOS', () => {
  const codexDesktop = {
    installed: true, version: '26.930.31730', appVersion: '26.930.31730', path: '/Applications/ChatGPT.app', installDirectory: '/Applications/ChatGPT.app',
    running: false, detectionFailed: false, detectionError: null, mirrorVersion: '26.1003.2', mirrorUpdateAvailable: true, mirrorError: null,
    latestVersion: '26.1003.2', updateAvailable: true, updateState: 'available', updateCheck: 'checked', updateError: null,
    uninstall: { available: false, reason: null, manualCommand: null },
  }
  function macSnapshot(): ToolboxSnapshot {
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    return {
      ...base,
      platform: {
        platform: 'macos', isMac: true, nodeRuntimeInstall: 'external', pythonRuntimeInstall: 'external',
        cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
        codexDesktop: { install: 'managed', launch: true, uninstall: false, windowsStore: false },
      },
      system: { ...base.system, desktopApps: { codex: codexDesktop } },
    } as unknown as ToolboxSnapshot
  }
  const claudeDesktop = {
    tool: 'claudeDesktop', installed: true, version: '1.18.30', path: '/Applications/Claude.app', installDirectory: '/Applications', running: false,
    installSupported: true, launchSupported: true, detectionError: null, installHint: null,
    configured: true, configurationReady: true, model: 'fixture-model', configurationSource: 'xingmang', configurationError: null,
    latestVersion: '1.18.34', updateAvailable: true,
  } as unknown as HomeProps['externalClients'][number]
  function row(markup: string, tool: string): string {
    const start = markup.indexOf(`data-testid="tool-row-${tool}"`)
    expect(start, `没有渲染出 ${tool} 那一行`).toBeGreaterThan(-1)
    const next = markup.indexOf('data-testid="tool-row-', start + 1)
    return markup.slice(start, next === -1 ? undefined : next)
  }
  const noop = () => undefined

  it('offers the exact bucket version on the Codex desktop row and on a Mac client row', () => {
    const markup = render({}, undefined, { snapshot: macSnapshot(), externalClients: [claudeDesktop], onUpdateDesktopApp: noop })
    expect(row(markup, 'codexDesktop')).toContain('可更新到 v26.1003.2')
    expect(row(markup, 'claudeDesktop')).toContain('data-testid="tool-claudeDesktop-update"')
    expect(row(markup, 'claudeDesktop')).toContain('可更新到 v1.18.34')
    // Without a way to update it, the client row says nothing about a newer version.
    const offline = render({}, undefined, { snapshot: macSnapshot(), externalClients: [claudeDesktop] })
    expect(row(offline, 'claudeDesktop')).not.toContain('可更新到')
    const current = { ...claudeDesktop, version: '1.18.34', updateAvailable: false } as typeof claudeDesktop
    expect(row(render({}, undefined, { snapshot: macSnapshot(), externalClients: [current], onUpdateDesktopApp: noop }), 'claudeDesktop')).not.toContain('可更新到')
  })

  it('leads the progress line with the target version while a desktop app updates', () => {
    const jobs = {
      claudeDesktop: { label: '正在下载 Claude Desktop 1.18.34', log: [], cancellable: true },
      codexDesktop: { label: '正在下载 Codex 桌面端 26.1003.2', log: [], cancellable: true },
    }
    const markup = render(jobs, undefined, {
      snapshot: macSnapshot(), externalClients: [claudeDesktop], onUpdateDesktopApp: noop,
      desktopUpdateTargets: { claudeDesktop: '1.18.34', codexDesktop: '26.1003.2' },
    })
    expect(row(markup, 'claudeDesktop')).toContain('更新到 v1.18.34 · 正在下载 Claude Desktop 1.18.34')
    expect(row(markup, 'codexDesktop')).toContain('更新到 v26.1003.2 · 正在下载 Codex 桌面端 26.1003.2')
    expect(row(markup, 'claudeDesktop')).not.toContain('data-testid="tool-claudeDesktop-update"')
  })

  it('says the old version is still there after a failed update, next to the reason button', () => {
    const markup = render({}, undefined, {
      snapshot: macSnapshot(), externalClients: [claudeDesktop], onUpdateDesktopApp: noop,
      desktopUpdateFailures: { claudeDesktop: {}, codexDesktop: {} }, onShowDesktopUpdateFailure: noop,
    })
    for (const tool of ['claudeDesktop', 'codexDesktop']) {
      expect(row(markup, tool), tool).toContain('更新失败，旧版本仍可正常使用')
      expect(row(markup, tool), tool).toContain(`data-testid="tool-${tool}-why"`)
    }
  })
})

describe('renderer-v2 home Antigravity cards', () => {
  const noop = () => undefined
  function row(markup: string, id: string): string {
    const start = markup.indexOf(`data-testid="tool-row-${id}"`)
    const next = markup.indexOf('data-testid="tool-row-', start + 1)
    expect(start, `没有渲染出 ${id} 那一行`).toBeGreaterThan(-1)
    return markup.slice(start, next < 0 ? undefined : next)
  }

  it('leaves the cards out until the check says this computer can run Antigravity', () => {
    expect(render({})).not.toContain('tool-row-antigravity')
    expect(render({}, undefined, { antigravity: { supported: false, cliInstalled: false, desktopInstalled: false, configured: false } })).not.toContain('tool-row-antigravity')
  })

  it('offers install on a missing program and open on an installed one, next to the other vendors', () => {
    const markup = render({}, undefined, { antigravity: { supported: true, cliInstalled: false, desktopInstalled: true, configured: true }, onInstallAntigravity: noop, onOpenAntigravity: noop })
    const cli = row(markup, 'antigravityCli')
    expect(cli).toContain('Antigravity 命令行')
    expect(cli).toContain('未安装')
    expect(cli).toContain('<span>安装</span></button>')
    expect(cli).toContain('命令行编程助手')
    const desktop = row(markup, 'antigravity')
    expect(desktop).toContain('<span>打开</span></button>')
    expect(desktop).toContain('data-testid="tool-antigravity-source"')
    // 装好以后中间那行不再是没装时的介绍（yoyo 2026-11-26「谷歌卡介绍改」）。
    expect(desktop).toContain('打开时自动使用当前账号')
    expect(desktop).not.toContain('可使用当前账号')
    expect(markup.indexOf('tool-row-codexDesktop')).toBeLessThan(markup.indexOf('tool-row-antigravity"'))
    expect(markup.indexOf('tool-row-antigravity"')).toBeLessThan(markup.indexOf('tool-row-grok'))
    expect(markup.indexOf('tool-row-grok')).toBeLessThan(markup.indexOf('tool-row-antigravityCli'))
  })

  it('still offers open when the settings are not the current account, since opening writes them', () => {
    const desktop = row(render({}, undefined, { antigravity: { supported: true, cliInstalled: true, desktopInstalled: true, configured: false } }), 'antigravity')
    expect(desktop).toContain('待连接')
    expect(desktop).toContain('<span>打开</span></button>')
    expect(desktop).toContain('打开时自动使用当前账号')
  })

  it('lets an installed card switch between the current account and the official account once something can handle it', () => {
    const account = { supported: true, cliInstalled: true, desktopInstalled: true, configured: true }
    const before = row(render({}, undefined, { antigravity: account }), 'antigravity')
    expect(before).toContain('v2-source-chip is-static')
    const markup = render({}, undefined, { antigravity: account, onSwitchAntigravitySource: noop })
    for (const id of ['antigravityCli', 'antigravity']) {
      expect(row(markup, id)).toContain('正在使用当前账号，点击切换')
      expect(row(markup, id)).not.toContain('v2-source-chip is-static')
    }
    // 待连接的那张照旧写「待连接」，切换在「…」菜单里。
    expect(row(render({}, undefined, { antigravity: { ...account, configured: false }, onSwitchAntigravitySource: noop }), 'antigravity')).toContain('待连接')
  })

  it('shows both cards on the official account with the sign-in line instead of the current-account one', () => {
    const official = { supported: true, cliInstalled: true, desktopInstalled: true, configured: false, official: true as const }
    const markup = render({}, undefined, { antigravity: official, onSwitchAntigravitySource: noop })
    for (const id of ['antigravityCli', 'antigravity']) {
      const card = row(markup, id)
      expect(card).toContain('正在使用官方账号，点击切换')
      expect(card).toContain('打开后使用 Google 账号登录')
      expect(card).not.toContain('打开时自动使用当前账号')
      expect(card).not.toContain('待连接')
      expect(card).toContain('<span>打开</span></button>')
    }
    const fixed = row(render({}, undefined, { antigravity: official }), 'antigravity')
    expect(fixed).toContain('v2-source-chip is-static')
    expect(fixed).toContain('官方账号')
  })

  it('holds both cards while one of them is switching, since they share the settings', () => {
    const label = '正在切回官方账号'
    const markup = render({ 'switch:antigravityCli': { label, log: [label] } }, undefined, {
      antigravity: { supported: true, cliInstalled: true, desktopInstalled: true, configured: true }, onSwitchAntigravitySource: noop, onOpenAntigravity: noop,
    })
    const cli = row(markup, 'antigravityCli')
    expect(cli).toContain(label)
    const desktop = row(markup, 'antigravity')
    expect(desktop).toMatch(/<button[^>]*disabled=""[^>]*data-testid="tool-antigravity-primary"|<button[^>]*data-testid="tool-antigravity-primary"[^>]*disabled=""/)
    expect(desktop).toContain('v2-source-chip is-static')
  })

  it('shows the install progress on the card that is installing', () => {
    const label = '正在校验下载文件的完整性…'
    const cli = row(render({ antigravityCli: { label, percent: 42, log: [label] } }, undefined, { antigravity: { supported: true, cliInstalled: false, desktopInstalled: false, configured: false } }), 'antigravityCli')
    expect(cli).toContain(label)
    expect(cli).toContain('42%')
    expect(cli).not.toContain('tool-antigravityCli-primary')
  })

  it('distinguishes uninstalling state from installing state when job.kind is uninstall', () => {
    const markup = render({ claude: { label: '正在卸载 Claude Code', kind: 'uninstall', log: ['正在卸载 Claude Code'] } })
    const claude = row(markup, 'claude')
    expect(claude).toContain('正在卸载 Claude Code')
    expect(claude).not.toContain('tool-claude-cancel')
    const hero = markup.slice(markup.indexOf('data-testid="home-hero"'), markup.indexOf('data-testid="home-recent-card"'))
    expect(hero).toContain('卸载中')
  })

  it('shows active install label and cancel action on hero card during installation', () => {
    const missing = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
    const base = snapshot({ claude: missing, codex: missing, grok: missing, gemini: missing })
    const allMissing = {
      ...base,
      platform: { platform: 'windows', cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' }, codexDesktop: { install: 'managed', launch: true, uninstall: true } },
      system: { ...base.system, desktopApps: { codex: { ...missing, appVersion: null } } },
    } as unknown as ToolboxSnapshot
    const markup = render({ claude: { label: '正在安装 Claude Code…', cancellable: true, log: [] } }, undefined, { snapshot: allMissing })
    const hero = markup.slice(markup.indexOf('data-testid="home-hero"'), markup.indexOf('data-testid="home-recent-card"'))
    expect(hero).toContain('正在安装 Claude Code…')
    expect(hero).toContain('data-testid="home-hero-cancel"')
  })

  it('keeps tool grids on the unified four-column class across 1-4 card counts', () => {
    expect(homeToolGridClass(1)).toBe('v2-home-tool-grid')
    expect(homeToolGridClass(2)).toBe('v2-home-tool-grid')
    expect(homeToolGridClass(3)).toBe('v2-home-tool-grid')
    expect(homeToolGridClass(4)).toBe('v2-home-tool-grid')
    const missing = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: missing, gemini: missing })
    const threeInstalled = {
      ...base,
      platform: { platform: 'windows', cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' }, codexDesktop: { install: 'managed', launch: true, uninstall: true } },
      system: { ...base.system, desktopApps: { codex: { ...cliStatus, appVersion: '1.0.0' } } },
    } as unknown as ToolboxSnapshot
    const workbuddy = {
      tool: 'workbuddy', installed: false, version: null, path: null, installDirectory: null, running: false,
      installSupported: false, launchSupported: false, detectionError: null, installHint: null,
    } as unknown as HomeProps['externalClients'][number]
    const markup = render({}, undefined, { snapshot: threeInstalled, externalClients: [workbuddy] })
    expect(markup).toContain('data-testid="home-tools-installed"><h3 class="v2-home-tool-group-title">已安装</h3><div class="v2-home-tool-grid">')
    expect(markup).toContain('安装 WorkBuddy 后，星芒将自动关联当前账号')
    expect(markup).toContain('data-testid="tool-workbuddy-install-note"')
    expect(markup).toContain('可能还需腾讯登录')
  })

  it('wires spotlight surface classes on hero and balance cards and disables spotlight on low-end, reduced-motion or high-contrast roots', () => {
    const markup = render({})
    expect(markup).toContain('class="v2-home-hero v2-spotlight-surface"')
    expect(markup).toContain('class="v2-home-balance v2-spotlight-surface"')
    const makeRoot = (dataset: Record<string, string>, classes: string[] = []) => ({
      dataset,
      classList: { contains: (name: string) => classes.includes(name) } as DOMTokenList,
    })
    expect(spotlightDisabled(null)).toBe(true)
    expect(spotlightDisabled(makeRoot({}))).toBe(false)
    expect(spotlightDisabled(makeRoot({ lowEnd: 'true' }))).toBe(true)
    expect(spotlightDisabled(makeRoot({ reducedMotion: 'true' }))).toBe(true)
    expect(spotlightDisabled(makeRoot({ systemReducedMotion: 'true' }))).toBe(true)
    expect(spotlightDisabled(makeRoot({ reduceMotion: '1' }))).toBe(true)
    expect(spotlightDisabled(makeRoot({}, ['hc']))).toBe(true)
  })

  it('formats Home 7-day spend tooltip labels and avoids clipping at both chart edges', () => {
    const start = new Date(2026, 9, 8, 0, 0, 0).getTime()
    expect(formatHomeWeekTooltip({ start, usd: 1.2 }, false)).toEqual({ label: '10月8日 周四', amount: '$1.20' })
    expect(formatHomeWeekTooltip({ start, usd: 0.48 }, true)).toEqual({ label: '今天 · 10月8日', amount: '$0.48' })
    expect(homeWeekTooltipEdge(0, 7)).toBe('left')
    expect(homeWeekTooltipEdge(1, 7)).toBe('near-left')
    expect(homeWeekTooltipEdge(3, 7)).toBe('center')
    expect(homeWeekTooltipEdge(5, 7)).toBe('near-right')
    expect(homeWeekTooltipEdge(6, 7)).toBe('right')
  })
})

// yoyo 2026-12-13 点「不让装」、字回「装前登录字」：没登录、余额为 $0 时首页工具卡的「安装」「更新」换字，点了照旧交给 App。
describe('renderer-v2 home install gate', () => {
  const noop = () => undefined
  const missing = { ...cliStatus, installed: false, version: null, path: null, installDirectory: null }
  const stale = { ...cliStatus, installSource: 'npm', updateAvailable: true, latestVersion: '9.9.9' }
  function windows(): ToolboxSnapshot {
    const base = snapshot({ claude: stale, codex: cliStatus, grok: missing, gemini: cliStatus })
    return {
      ...base,
      platform: {
        platform: 'windows', isMac: false, nodeRuntimeInstall: 'managed', pythonRuntimeInstall: 'managed',
        cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
        codexDesktop: { install: 'managed', launch: true, uninstall: true, windowsStore: true },
      },
    } as unknown as ToolboxSnapshot
  }
  const claudeDesktop = {
    tool: 'claudeDesktop', installed: false, version: null, path: null, installDirectory: null, running: false,
    installSupported: true, launchSupported: true, detectionError: null, installHint: null,
  } as unknown as HomeProps['externalClients'][number]
  const antigravity = { supported: true, cliInstalled: false, desktopInstalled: true, configured: true }
  function row(markup: string, id: string): string {
    const start = markup.indexOf(`data-testid="tool-row-${id}"`)
    expect(start, `没有渲染出 ${id} 那一行`).toBeGreaterThan(-1)
    const next = markup.indexOf('data-testid="tool-row-', start + 1)
    return markup.slice(start, next < 0 ? undefined : next)
  }
  function gated(gate: HomeProps['installGate']): string {
    return render({}, undefined, {
      snapshot: windows(), externalClients: [claudeDesktop], antigravity, installGate: gate,
      onInstallAntigravity: noop, onOpenAntigravity: noop,
    })
  }

  it('asks a signed-out customer to log in on every install and update button of the tool cards', () => {
    const markup = gated('login')
    expect(row(markup, 'grok')).toContain('<span>登录后安装</span></button>')
    expect(row(markup, 'claudeDesktop')).toContain('<span>登录后安装</span></button>')
    expect(row(markup, 'antigravityCli')).toContain('<span>登录后安装</span></button>')
    expect(row(markup, 'claude')).toMatch(/data-testid="tool-claude-update"[^>]*>(?:<[^>]+>)*登录后更新/)
    expect(row(markup, 'claude')).not.toContain('可更新到')
    // 打开不拦。
    expect(row(markup, 'antigravity')).toContain('<span>打开</span></button>')
  })

  it('asks for a top-up instead when the current account has nothing to spend', () => {
    const markup = gated('recharge')
    expect(row(markup, 'grok')).toContain('<span>充值后安装</span></button>')
    expect(row(markup, 'claudeDesktop')).toContain('<span>充值后安装</span></button>')
    expect(row(markup, 'antigravityCli')).toContain('<span>充值后安装</span></button>')
    expect(row(markup, 'claude')).toMatch(/data-testid="tool-claude-update"[^>]*>(?:<[^>]+>)*充值后更新/)
  })

  it('renames the desktop app update link the same way on a Mac', () => {
    const codexDesktop = {
      installed: true, version: '26.930.31730', appVersion: '26.930.31730', path: '/Applications/ChatGPT.app', installDirectory: '/Applications/ChatGPT.app',
      running: false, detectionFailed: false, detectionError: null, mirrorVersion: '26.1003.2', mirrorUpdateAvailable: true, mirrorError: null,
      latestVersion: '26.1003.2', updateAvailable: true, updateState: 'available', updateCheck: 'checked', updateError: null,
      uninstall: { available: false, reason: null, manualCommand: null },
    }
    const base = snapshot({ claude: cliStatus, codex: cliStatus, grok: cliStatus, gemini: cliStatus })
    const mac = {
      ...base,
      platform: {
        platform: 'macos', isMac: true, nodeRuntimeInstall: 'external', pythonRuntimeInstall: 'external',
        cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' },
        codexDesktop: { install: 'managed', launch: true, uninstall: false, windowsStore: false },
      },
      system: { ...base.system, desktopApps: { codex: codexDesktop } },
    } as unknown as ToolboxSnapshot
    const markup = render({}, undefined, { snapshot: mac, onUpdateDesktopApp: noop, installGate: 'recharge' })
    expect(row(markup, 'codexDesktop')).toMatch(/data-testid="tool-codexDesktop-update"[^>]*>(?:<[^>]+>)*充值后更新/)
    expect(row(markup, 'codexDesktop')).not.toContain('可更新到')
  })

  it('keeps the usual words when nothing stops the install', () => {
    for (const gate of [null, undefined]) {
      const markup = gated(gate)
      expect(row(markup, 'grok')).toContain('<span>安装</span></button>')
      expect(row(markup, 'claude')).toContain('可更新到 v9.9.9')
      expect(markup).not.toMatch(/(登录|充值)后(安装|更新)/)
    }
  })
})

describe('tool connection evidence', () => {
  function inspect(change: Partial<ProviderConfigSummary> = {}, options: Partial<ConnectionContext> = {}) {
    const data = snapshot({ claude: { ...cliStatus, installSource: 'native' }, codex: cliStatus, grok: cliStatus })
    const config = { ...data.config.providers.claude, model: 'claude-sonnet-4-5', relayLine: 'direct' as const, ...change }
    data.config.providers.claude = config
    const [tool] = presentTools(data, null)
    return describeConnection(tool, { account: '星芒账号', config, ...options })
  }

  it('offers details only for tools supported by the local capabilities', () => {
    const markup = render({}, undefined, { onInspect: async () => undefined,
      antigravity: { supported: false, cliInstalled: false, desktopInstalled: false, configured: false } })
    const triggers = Array.from(markup.matchAll(/data-testid="tool-([a-zA-Z]+)-connection"/g), match => match[1])
    expect(triggers.sort()).toEqual(['claude', 'codex', 'grok'])
  })

  it('shows the usage shortcut only for a confirmed current connection', () => {
    const match = { configurationAccountMatched: true }
    expect(inspect(match).usageVerified).toBe(true)
    expect(inspect(match, { account: '历史账号' }).usageVerified).toBe(true)
    for (const item of [inspect(), inspect({ configurationAccountMatched: false }), inspect({ ...match, configurationKeyReplaced: true }),
      inspect({ ...match, relayRouteState: 'restart' }), inspect({ ...match, configurationOwnership: 'manual' }),
      inspect({ ...match, configurationConflict: 'conflict' }), inspect(match, { account: null }), inspect(match, { syncError: 'ETIMEDOUT' }),
      inspect(match, { pending: true }), inspect(match, { offline: true })]) expect(item.usageVerified).toBeFalsy()
  })

  it('separates local settings from model checks and from native replies', () => {
    const local = inspect()
    expect(local.program).toContain('原生')
    expect(local.program).toContain('1.2.3')
    expect(local.source).toContain('当前账号')
    expect(local.settings).toContain('已核对')
    expect(local.route).toContain('线路2')
    expect(local.listed).toBeUndefined()
    expect(local.opened).toBeUndefined()
    expect(inspect({}, { account: '历史账号' }).source).toContain('历史账号')
    expect(inspect({ relayRouteState: 'restart' }).note).toContain('重开')
    expect(inspect({ officialLoginPresent: true, hasApiKey: false, matchesRelay: false, actualBaseUrl: '' }).source).toContain('官方')
    expect(inspect({ configurationOwnership: 'manual' }).source).toContain('手动')
  })

  it('withholds managed status for stale identities, conflicts, missing credentials and failed provisioning', () => {
    for (const item of [
      inspect({ hasApiKey: false, actualBaseUrl: '', matchesRelay: false }),
      inspect({ configurationConflict: 'C:/Fixture/sk-not-a-real-key' }),
      inspect({ configurationOwnership: 'unknown', configurationAccountMatched: false }),
      inspect({ configurationOwnership: 'changed' }), inspect({ configurationKeyReplaced: true }),
      inspect({ claudeCustomCredential: true }), inspect({ relayRouteState: 'managed-elsewhere' }),
      inspect({ configBroken: true }), inspect({}, { offline: true }), inspect({}, { account: null }),
      inspect({}, { pending: true }), inspect({}, { failed: true }), inspect({}, { syncError: 'ETIMEDOUT sk-not-a-real-key' }),
    ]) {
      expect(item.source).not.toContain('当前账号')
      expect(item.settings).not.toContain('已核对')
      expect(item.listed).toBeUndefined()
      expect(item.route).toBeUndefined()
      expect(JSON.stringify(item)).not.toMatch(/sk-|ETIMEDOUT|Fixture|https?:|claude-sonnet/)
    }
    expect(inspect({}, { syncError: 'ETIMEDOUT' }).note).toMatch(/网络|超时/)
    expect(inspect({ configurationConflict: 'other' }).action).toBe('review')
    expect(inspect({}, { config: undefined }).program).toContain('已找到')
    expect(inspect({}, { config: undefined }).source).not.toContain('当前账号')
    expect(inspect({ model: 'gpt-sk-secret-token' }).model).toBeUndefined()
  })

  it('binds launch evidence to one inspection and tool and drops skipped checks and late completions', () => {
    const config = snapshot({}).config.providers.claude
    const begin = () => beginLaunchEvidence(config, 'claude')
    const record = begin()
    record({ ...config }, 'ok', true)
    expect(launchEvidenceFor(config, 'claude')).toMatchObject({ listed: true, opened: true })
    expect(launchEvidenceFor(config, 'codexDesktop')).toBeUndefined()
    expect(launchEvidenceFor({ ...config }, 'claude')).toBeUndefined()
    const next = begin()
    record(config, 'ok', true)
    next(config, 'skipped', false)
    expect(launchEvidenceFor(config, 'claude')?.listed).toBeUndefined()
    expect(launchEvidenceFor(config, 'claude')?.opened).toBeFalsy()
    begin()({ ...config, model: 'another-model' }, 'ok', true)
    expect(launchEvidenceFor(config, 'claude')?.listed).toBeUndefined()
    expect(launchEvidenceFor(config, 'claude')?.changed).toBe(true)
  })
})

describe('target feedback', () => {
  const cliInstall = { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' } as const
  it('keeps the selected installation in front of previously installed tools', () => {
    const markup = render({ grok: { label: '正在下载 Grok CLI', log: [], cancellable: true } })
    expect(markup.split('data-testid="home-hero"')[1].split('data-testid="home-recent-card"')[0]).toContain('正在下载 Grok CLI')
  })

  it('keeps retry and detection actions while another provider is writing', () => {
    const base = keylessSnapshot('grok')
    base.platform = { ...base.platform, cliInstall }
    const clis = { ...base.system.clis, grok: { ...base.system.clis.grok, installed: false },
      claude: { ...base.system.clis.claude, installed: false, detectionFailed: true } }
    const html = render({}, undefined, { snapshot: { ...base, system: { ...base.system, clis } },
      bootstrap: { phase: 'configuring', percent: 65, label: '正在写入密钥', scope: 'scope', writing: ['codex'] },
      installFailures: { grok: { reason: '下载超时。' } } as HomeProps['installFailures'], onShowInstallFailure: () => undefined })
    expect(html.split('data-testid="tool-grok-primary"')[1]?.split('</button>')[0]).toContain('重试')
    expect(html.split('data-testid="tool-claude-primary"')[1]?.split('</button>')[0]).toContain('重新检测')
  })

  for (const [cli, desktop] of [[false, true], [true, false], [true, true], [false, false]]) {
    it('scopes shared writes to installed tools with CLI=' + cli + ' and desktop=' + desktop, () => {
      const base = keylessSnapshot('codex')
      const system = { ...base.system, clis: { ...base.system.clis, codex: { ...base.system.clis.codex, installed: cli } },
        desktopApps: { ...base.system.desktopApps, codex: { ...base.system.desktopApps.codex, installed: desktop } } }
      const platform = { ...base.platform, cliInstall, codexDesktop: { ...base.platform.codexDesktop, launch: true, install: 'managed' as const } }
      const markup = render({}, undefined, { snapshot: { ...base, system, platform },
        bootstrap: { phase: 'configuring', percent: 65, label: '正在写入密钥', scope: 'scope', writing: ['codex'] } })
      for (const [id, installed] of [['codex', cli], ['codexDesktop', desktop]] as const) {
        const button = markup.split('data-testid="tool-' + id + '-primary"')[1]?.split('</button>')[0]
        expect(button, id).toContain(installed ? '写入中' : '安装')
        if (!installed) expect(button).not.toMatch(/写入中|核对中/)
      }
    })
  }
})
