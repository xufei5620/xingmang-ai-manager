import { describe, expect, it } from 'vitest'
import { activeProviderIds, providerIds } from './catalog'
import { externalToolIds } from './external-client-contract'
import {
  buildFeedbackEnvironmentLines,
  buildFeedbackRuntimeLines,
  buildFeedbackToolRouteCertificateLines,
  pickFeedbackRuntimeSnapshot,
  resolveFeedbackRelayRoute,
  resolveFeedbackToolRoute,
  type FeedbackRuntimeInput,
  type FeedbackCliConfig,
  type FeedbackCliStatus,
  type FeedbackExternalClient,
} from './feedback-environment'
import { createRelayEndpointRoutingSnapshot, createToolRouteRoutingSnapshot } from './relay-sites'
import type { SystemSnapshot } from './system-service'

const installed: FeedbackCliStatus = {
  installed: true,
  version: '2.1.277',
  installSource: 'npm',
}

const pointingAtAccount: FeedbackCliConfig = {
  exists: true,
  hasApiKey: true,
  matchesRelay: true,
  model: 'claude-opus-5',
}

function statusesWith(overrides: Partial<Record<string, FeedbackCliStatus>> = {}) {
  return Object.fromEntries(
    providerIds.map((provider) => [provider, overrides[provider] ?? installed]),
  ) as Record<(typeof providerIds)[number], FeedbackCliStatus>
}

describe('buildFeedbackEnvironmentLines', () => {
  it('reports version, install source and account state for every managed CLI', () => {
    const lines = buildFeedbackEnvironmentLines({
      clis: statusesWith(),
      readConfig: () => pointingAtAccount,
    })

    expect(lines).toHaveLength(activeProviderIds.length + externalToolIds.length)
    expect(lines[0]).toBe('Claude Code: 已安装 2.1.277（应用托管）；配置：指向当前账号，模型 claude-opus-5')
  })

  // Gemini CLI 下线（2026-10-14）：星芒不再查它装没装，报告里也不该有一行不准的状态。
  it('leaves the retired Gemini CLI out even when the cached scan still carries it', () => {
    const text = buildFeedbackEnvironmentLines({
      clis: statusesWith({ gemini: { ...installed, version: '0.60.0', installSource: 'path' } }),
      readConfig: () => pointingAtAccount,
    }).join('\n')

    expect(text).not.toContain('Gemini')
    expect(text).not.toContain('0.60.0')
  })

  it('names the Codex connection and flags one Codex ignores', () => {
    const codexLine = (config: FeedbackCliConfig) => buildFeedbackEnvironmentLines({
      clis: statusesWith(),
      readConfig: (provider) => provider === 'codex' ? config : pointingAtAccount,
    }).find((line) => line.startsWith('Codex CLI'))
    expect(codexLine({ ...pointingAtAccount, codexProviderName: 'XingmangAI', codexProviderShadowed: false })).toMatch(/，连接名 XingmangAI$/)
    expect(codexLine({ ...pointingAtAccount, codexProviderName: 'openai', codexProviderShadowed: true })).toMatch(/，连接名 openai（Codex 不认，要修）$/)
    expect(codexLine({ ...pointingAtAccount, codexProviderName: 'bad\nname"x', codexProviderShadowed: false })).toMatch(/，连接名 badnamex$/)
  })

  it('labels the other install sources and leaves Grok unlabelled', () => {
    const lines = buildFeedbackEnvironmentLines({
      clis: statusesWith({
        claude: { ...installed, version: '2.1.277', installSource: 'path' },
        codex: { ...installed, version: '0.155.1', installSource: 'native' },
        grok: { ...installed, version: '1.0.40', installSource: undefined },
      }),
      readConfig: () => pointingAtAccount,
    })
    const text = lines.join('\n')

    expect(text).toContain('Claude Code: 已安装 2.1.277（其他来源）')
    expect(text).toContain('Codex CLI: 已安装 0.155.1（官方安装器）')
    // Grok 的安装与更新走原生通道，界面不给它标来源，报告同样不标。
    expect(text).toContain('Grok CLI: 已安装 1.0.40；')
  })

  it('separates not installed, probe failure and unknown version', () => {
    const lines = buildFeedbackEnvironmentLines({
      clis: statusesWith({
        claude: { installed: false, version: null },
        codex: { installed: false, version: null, detectionFailed: true },
        grok: { installed: true, version: null },
      }),
      readConfig: () => null,
    })
    const text = lines.join('\n')

    expect(text).toContain('Claude Code: 未安装；配置：未能读取')
    expect(text).toContain('Codex CLI: 检测失败；')
    expect(text).toContain('Grok CLI: 已安装（版本未知）；')
  })

  it('distinguishes a config that points elsewhere from one that does not exist', () => {
    const lines = buildFeedbackEnvironmentLines({
      clis: statusesWith(),
      readConfig: (provider) => provider === 'claude'
        ? { exists: true, hasApiKey: true, matchesRelay: false, model: '' }
        : { exists: false, hasApiKey: false, matchesRelay: false, model: '' },
    })
    const text = lines.join('\n')

    expect(text).toContain('Claude Code: 已安装 2.1.277（应用托管）；配置：未指向当前账号')
    expect(text).toContain('Codex CLI: 已安装 2.1.277（应用托管）；配置：未配置')
  })

  it('carries the verified-version advice a support reply needs', () => {
    const lines = buildFeedbackEnvironmentLines({
      clis: statusesWith({
        claude: {
          ...installed,
          version: '2.1.275',
          versionAdvice: {
            recommendedVersion: '2.1.277',
            blockedReason: '该版本对网关地址的请求会报 400',
            onRecommended: false,
            pinned: true,
            rollbackAvailable: true,
          },
        },
      }),
      readConfig: () => pointingAtAccount,
    })

    expect(lines[0]).toContain('推荐 2.1.277')
    expect(lines[0]).toContain('已知问题: 该版本对网关地址的请求会报 400')
  })

  it('writes 未能读取 for every CLI when no scan has been cached yet', () => {
    const lines = buildFeedbackEnvironmentLines({ clis: null, readConfig: () => pointingAtAccount })

    expect(lines).toEqual([...activeProviderIds, ...externalToolIds].map(() => expect.stringContaining('未能读取')))
    expect(lines.join('\n')).not.toContain('配置：')
  })

  it('survives a config read that throws instead of failing the whole report', () => {
    const lines = buildFeedbackEnvironmentLines({
      clis: statusesWith(),
      readConfig: (provider) => {
        if (provider === 'claude') throw new Error('目录被替换成了链接')
        return pointingAtAccount
      },
    })

    expect(lines[0]).toContain('配置：未能读取')
    expect(lines[1]).toContain('指向当前账号')
  })

  it('answers the same three questions for the external desktop clients', () => {
    const clients: FeedbackExternalClient[] = [
      { tool: 'workbuddy', installed: true, version: '1.4.2', model: 'gpt-5.4', configurationSource: 'xingmang', detectionError: null },
      { tool: 'claudeDesktop', installed: true, version: null, model: 'claude-opus-5', configurationSource: 'other', detectionError: null },
      { tool: 'opencode', installed: false, version: null, model: null, configurationSource: 'missing', detectionError: null },
    ]
    const text = buildFeedbackEnvironmentLines({
      clis: statusesWith(), readConfig: () => pointingAtAccount, externalClients: clients,
    }).join('\n')

    expect(text).toContain('WorkBuddy: 已安装 1.4.2；配置：指向当前账号，模型 gpt-5.4')
    expect(text).toContain('Claude Desktop: 已安装（版本未知）；配置：未指向当前账号，模型 claude-opus-5')
    // 已下架的 OpenCode（yoyo 2026-12-06）：哪怕老版本的检测结果里还有它，报告也不再写这一行。
    expect(text).not.toContain('OpenCode')
  })

  it('separates a client detection failure from a config that cannot be read', () => {
    const text = buildFeedbackEnvironmentLines({
      clis: statusesWith(),
      readConfig: () => pointingAtAccount,
      externalClients: [
        { tool: 'workbuddy', installed: false, version: null, model: null, configurationSource: 'missing', detectionError: '无法读取安装记录' },
        { tool: 'claudeDesktop', installed: true, version: '2.2553.1.0', model: null, configurationSource: 'unknown', detectionError: null },
      ],
    }).join('\n')

    expect(text).toContain('WorkBuddy: 检测失败；')
    expect(text).toContain('Claude Desktop: 已安装 2.2553.1.0；配置：未能读取')
    // 这一轮没检测到的客户端仍旧各占一行，不会从报告里消失。
    const partial = buildFeedbackEnvironmentLines({
      clis: statusesWith(),
      readConfig: () => pointingAtAccount,
      externalClients: [{ tool: 'workbuddy', installed: true, version: '1.4.2', model: null, configurationSource: 'missing', detectionError: null }],
    }).join('\n')
    expect(partial).toContain('Claude Desktop: 未能读取')
  })

  it('never carries an API key, a relay address or the site name', () => {
    const lines = buildFeedbackEnvironmentLines({
      clis: statusesWith(),
      // 真实的 inspectProviderConfig 会带上 apiKey / baseUrl 等字段，这里
      // 多塞几个进去，钉住构造器只读它声明的那几个。
      readConfig: () => ({
        ...pointingAtAccount,
        apiKey: 'sk-private-feedback-key',
        baseUrl: 'https://xm.solov.cc',
        actualBaseUrl: 'https://xm.solov.cc',
      } as FeedbackCliConfig),
    })
    const text = lines.join('\n')

    for (const secret of ['sk-private-feedback-key', 'solov', 'http', '星芒']) {
      expect(text).not.toContain(secret)
    }
  })
})

function runtimeInput(overrides: Partial<FeedbackRuntimeInput> = {}): FeedbackRuntimeInput {
  return {
    snapshot: {
      checkedAt: '2026-09-22T10:00:00.000Z',
      runtime: {
        node: { installed: true, version: 'v22.12.0', path: 'C:\\Program Files\\nodejs\\node.exe' },
        npm: { installed: true, version: '10.9.0', path: 'C:\\Program Files\\nodejs\\npm.cmd' },
        python: { installed: false, version: null, path: null },
        git: { installed: false, version: null, path: null, detectionFailed: true },
      },
      codexDesktop: { installed: true, version: '1.0.0', appVersion: '26.915.1', path: null, running: true },
      region: 'mainland-china',
    },
    platform: 'win32',
    executionMode: 'same-user',
    appDirectory: 'C:\\Program Files\\XingMang',
    dataDirectory: 'C:\\Users\\alice\\AppData\\Roaming\\xingmang',
    managedDirectory: 'C:\\ProgramData\\XingMangAI\\Cli',
    locale: 'zh-CN',
    timeZone: 'Asia/Shanghai',
    ...overrides,
  }
}

describe('buildFeedbackRuntimeLines', () => {
  it('lists system runtimes with version and location, separately from the bundled Node', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput())

    expect(lines).toEqual([
      '系统 Node.js: 已安装 v22.12.0，位置 C:\\Program Files\\nodejs\\node.exe',
      'npm: 已安装 10.9.0，位置 C:\\Program Files\\nodejs\\npm.cmd',
      'Python: 未安装',
      'Git: 检测失败',
      'Codex 桌面端: 已安装 26.915.1，正在运行',
      '网络位置: 中国大陆',
      '运行权限: 普通用户',
      '软件位置: C:\\Program Files\\XingMang',
      '数据目录: C:\\Users\\alice\\AppData\\Roaming\\xingmang',
      '托管目录: C:\\ProgramData\\XingMangAI\\Cli',
      '系统语言与时区: zh-CN，Asia/Shanghai',
      '以上来自 2026-09-22T10:00:00.000Z 的扫描',
    ])
  })

  it('opens with the macOS version and tells an Intel Mac apart from the Intel build under Rosetta', () => {
    const mac = (appArch: string, translated: boolean) => buildFeedbackRuntimeLines(runtimeInput({
      platform: 'darwin',
      executionMode: null,
      mac: { systemVersion: '13.6.1', appArch, translated },
    })).slice(0, 2)

    expect(mac('x64', false)).toEqual(['macOS 版本: 13.6.1', 'Mac 芯片: Intel 处理器，装的是 Intel 版'])
    expect(mac('x64', true)).toEqual(['macOS 版本: 13.6.1', 'Mac 芯片: Apple 芯片，装的是 Intel 版（经 Rosetta 转换运行）'])
    expect(mac('arm64', false)).toEqual(['macOS 版本: 13.6.1', 'Mac 芯片: Apple 芯片，装的是 M 系列芯片版'])
    expect(buildFeedbackRuntimeLines(runtimeInput({
      platform: 'darwin',
      executionMode: null,
      mac: { systemVersion: ' ', appArch: 'x64', translated: false },
    }))[0]).toBe('macOS 版本: 未能读取')
  })

  it('adds no Mac lines off the Mac or when the host passes none', () => {
    const mac = { systemVersion: '13.6.1', appArch: 'x64', translated: false }
    for (const input of [runtimeInput({ mac }), runtimeInput({ platform: 'darwin', executionMode: null })]) {
      expect(buildFeedbackRuntimeLines(input).some((line) => line.startsWith('macOS 版本') || line.startsWith('Mac 芯片'))).toBe(false)
    }
  })

  it('names the route this run uses right below the network location, ahead of the certificate line', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ relayRoute: '只用线路2', certificateTrust: '这台电脑装了公司或安全软件的证书。' }))
    const at = lines.indexOf('网络位置: 中国大陆')

    expect(lines.slice(at, at + 3)).toEqual([
      '网络位置: 中国大陆',
      '连接线路: 只用线路2',
      '安全证书: 这台电脑装了公司或安全软件的证书。',
    ])
  })

  it('names the route even before any scan has finished, since it was fixed at startup', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ snapshot: null, relayRoute: '只用线路1' }))

    expect(lines[lines.indexOf('网络位置: 未能读取') + 1]).toBe('连接线路: 只用线路1')
  })

  it('adds no route line when none is passed', () => {
    for (const relayRoute of [undefined, null, '  ']) {
      expect(buildFeedbackRuntimeLines(runtimeInput({ relayRoute })).some((line) => line.startsWith('连接线路'))).toBe(false)
    }
  })

  it('adds the latest certificate conclusion right after the network location', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ certificateTrust: '这台电脑装了公司或安全软件的证书。' }))

    expect(lines[lines.indexOf('网络位置: 中国大陆') + 1]).toBe('安全证书: 这台电脑装了公司或安全软件的证书。')
    expect(buildFeedbackRuntimeLines(runtimeInput()).some((line) => line.startsWith('安全证书'))).toBe(false)
  })

  it('never carries the public IP or country code from the scan into the report', () => {
    const scanned = {
      checkedAt: '2026-09-22T10:00:00.000Z',
      network: { publicIp: '198.51.100.18', countryCode: 'JP', region: 'outside-mainland-china', checkedAt: '2026-09-22T10:00:00.000Z', error: null },
      runtime: runtimeInput().snapshot?.runtime,
      clis: {},
      desktopApps: { codex: runtimeInput().snapshot?.codexDesktop },
    } as unknown as SystemSnapshot
    const picked = pickFeedbackRuntimeSnapshot(scanned)
    const text = buildFeedbackRuntimeLines(runtimeInput({ snapshot: picked })).join('\n')

    expect(JSON.stringify(picked)).not.toContain('198.51.100.18')
    expect(text).toContain('网络位置: 中国大陆以外')
    expect(text).not.toContain('198.51.100.18')
    expect(text).not.toContain('JP')
  })

  it('treats a missing scan as no snapshot', () => {
    expect(pickFeedbackRuntimeSnapshot(null)).toBeNull()
  })

  it('flags an outdated system Node so support does not have to compare versions by hand', () => {
    const input = runtimeInput()
    const snapshot = input.snapshot
    if (!snapshot) throw new Error('fixture must carry a snapshot')
    const lines = buildFeedbackRuntimeLines({
      ...input,
      snapshot: { ...snapshot, runtime: { ...snapshot.runtime, node: { installed: true, version: 'v16.0.0', path: null, tooOld: true } } },
    })

    expect(lines[0]).toBe('系统 Node.js: 已安装 v16.0.0，版本过低')
  })

  it('says why the app was treated as an ordinary user when the startup probe learned nothing', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ executionMode: 'same-user', executionProbeFailure: 'blocked' }))

    expect(lines).toContain('运行权限: 普通用户（没能确认是不是管理员：权限确认被安全软件或电脑的管控策略拦截，已按普通用户处理）')
  })

  it('says why an administrator run kept the strict handling when the startup probe failed', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ executionMode: 'trusted-only', executionProbeFailure: 'timeout' }))

    expect(lines).toContain('运行权限: 以管理员身份运行（细节没能确认：权限确认超过 15 秒未完成，常见于电脑运行较慢或刚开机，已按管理员处理）')
  })

  it('states a real administrator run plainly once the probe is known to have succeeded', () => {
    expect(buildFeedbackRuntimeLines(runtimeInput({ executionMode: 'trusted-only', executionProbeFailure: null })))
      .toContain('运行权限: 以管理员身份运行')
    expect(buildFeedbackRuntimeLines(runtimeInput({ executionMode: 'trusted-only' })))
      .toContain('运行权限: 以管理员身份运行')
    expect(buildFeedbackRuntimeLines(runtimeInput({ executionMode: 'same-user', executionProbeFailure: null })))
      .toContain('运行权限: 普通用户')
  })

  it('says whether error reports and anonymous usage stats are sent, right below the privilege line', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ privacy: { crashReporting: true, anonymousUsage: false } }))

    expect(lines.slice(lines.indexOf('运行权限: 普通用户'), lines.indexOf('软件位置: C:\\Program Files\\XingMang'))).toEqual([
      '运行权限: 普通用户',
      '错误报告：开',
      '匿名使用统计：关',
    ])
    expect(buildFeedbackRuntimeLines(runtimeInput({ privacy: { crashReporting: false, anonymousUsage: true } })))
      .toEqual(expect.arrayContaining(['错误报告：关', '匿名使用统计：开']))
  })

  it('keeps the two switch lines even before any scan and off Windows, since they are not read from the scan', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ snapshot: null, platform: 'darwin', privacy: { crashReporting: true, anonymousUsage: true } }))

    expect(lines).toEqual(expect.arrayContaining(['错误报告：开', '匿名使用统计：开']))
  })

  it('adds no switch lines when the host passes none', () => {
    for (const privacy of [undefined, null]) {
      expect(buildFeedbackRuntimeLines(runtimeInput({ privacy })).some((line) => line.startsWith('错误报告') || line.startsWith('匿名使用统计'))).toBe(false)
    }
  })

  it('omits the privilege line outside Windows', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ platform: 'darwin', executionMode: 'same-user' }))

    expect(lines.some((line) => line.startsWith('运行权限'))).toBe(false)
  })

  it('says unreadable instead of guessing when no scan has finished yet', () => {
    const lines = buildFeedbackRuntimeLines(runtimeInput({ snapshot: null, managedDirectory: null, locale: null, timeZone: null }))

    expect(lines).toEqual([
      '系统 Node.js: 未能读取',
      'npm: 未能读取',
      'Python: 未能读取',
      'Git: 未能读取',
      'Codex 桌面端: 未能读取',
      '网络位置: 未能读取',
      '运行权限: 普通用户',
      '软件位置: C:\\Program Files\\XingMang',
      '数据目录: C:\\Users\\alice\\AppData\\Roaming\\xingmang',
    ])
  })
})

describe('resolveFeedbackRelayRoute', () => {
  // 设置里选项的叫法：默认那条（CF）是线路1，直连是线路2（yoyo 10-14）。
  it('names the option the xingmang account runs with, and under auto the line it is on right now', () => {
    expect(resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({ solov: 'direct' }), 'solov')).toBe('只用线路2')
    expect(resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({ solov: 'primary' }), 'solov')).toBe('只用线路1')
    expect(resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({}), 'solov')).toBe('自动（这次用的是线路1）')
    let line: 'primary' | 'direct' = 'direct'
    const routing = createRelayEndpointRoutingSnapshot({ solov: 'auto' }, () => ({ solov: { line, settled: true } }))
    expect(resolveFeedbackRelayRoute(routing, 'solov')).toBe('自动（这次用的是线路2）')
    line = 'primary'
    expect(resolveFeedbackRelayRoute(routing, 'solov')).toBe('自动（这次用的是线路1）')
  })

  // 历史账号按入口叫同样的名字：默认线路（CF）是线路1，直连是线路2。
  it('names the legacy account lines by the same entries', () => {
    expect(resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({ 'solov-api': 'direct' }), 'solov-api')).toBe('只用线路2')
    expect(resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({ 'solov-api': 'primary' }), 'solov-api')).toBe('只用线路1')
    expect(resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({}), 'solov-api')).toBe('自动（这次用的是线路1）')
    let line: 'primary' | 'direct' = 'direct'
    const routing = createRelayEndpointRoutingSnapshot({ 'solov-api': 'auto' }, () => ({ 'solov-api': { line, settled: true } }))
    expect(resolveFeedbackRelayRoute(routing, 'solov-api')).toBe('自动（这次用的是线路2）')
    line = 'primary'
    expect(resolveFeedbackRelayRoute(routing, 'solov-api')).toBe('自动（这次用的是线路1）')
  })

  it('follows the account site, not the other site the settings chose a route for', () => {
    const routing = createRelayEndpointRoutingSnapshot({ solov: 'direct' }, () => ({ 'solov-api': { line: 'direct', settled: true } }))
    expect(resolveFeedbackRelayRoute(routing, 'solov-api')).toBe('自动（这次用的是线路2）')
    expect(resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({ solov: 'direct', 'solov-api': 'primary' }), 'solov-api')).toBe('只用线路1')
  })

  it('resolves a missing or retired site id the way the rest of the app does', () => {
    const routing = createRelayEndpointRoutingSnapshot({ solov: 'direct' })

    expect(resolveFeedbackRelayRoute(routing, null)).toBe('只用线路2')
    expect(resolveFeedbackRelayRoute(routing, 'sub2api')).toBe('只用线路2')
  })

  it('never carries an address into the report', () => {
    const routes = [
      resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({ solov: 'direct' }), 'solov'),
      resolveFeedbackRelayRoute(createRelayEndpointRoutingSnapshot({ solov: 'auto' }, () => ({ solov: { line: 'direct', settled: true } })), 'solov'),
    ].join(' ')

    for (const fragment of ['http', '38.147', 'solov', ':8443']) {
      expect(routes).not.toContain(fragment)
    }
  })
})

describe('resolveFeedbackToolRoute', () => {
  it('names the line written into the tools for the xingmang account only', () => {
    let line: 'primary' | 'direct' = 'direct'
    const toolRouting = createToolRouteRoutingSnapshot({ solov: 'auto', 'solov-api': 'direct' }, () => ({}), () => line)
    expect(resolveFeedbackToolRoute(toolRouting, 'solov')).toBe('线路2')
    line = 'primary'
    expect(resolveFeedbackToolRoute(toolRouting, 'solov')).toBe('线路1')
    expect(resolveFeedbackToolRoute(toolRouting, 'solov-api')).toBeNull()
  })

  it('prints the tool line under the connection line in the report', () => {
    const lines = buildFeedbackRuntimeLines({ snapshot: null, platform: 'darwin', executionMode: null, relayRoute: '自动（这次用的是线路1）', toolRoute: '线路2', appDirectory: null, dataDirectory: null, managedDirectory: null, locale: null, timeZone: null })
    expect(lines[lines.indexOf('连接线路: 自动（这次用的是线路1）') + 1]).toBe('工具线路: 线路2')
  })
})

describe('buildFeedbackToolRouteCertificateLines', () => {
  const fingerprint256 = Array.from({ length: 32 }, () => 'AB').join(':')
  // RFC 5737 documentation addresses only.
  const failure = {
    line: 'direct' as const,
    at: Date.parse('2026-10-13T08:00:00.000Z'),
    label: 'normal' as const,
    certificates: [
      { address: '192.0.2.10', issuer: 'CN=Some Firewall CA, O=Firewall', subject: 'CN=xm-direct.solov.cc', fingerprint256, verifyError: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' },
      { address: '192.0.2.11', issuer: '', subject: '', fingerprint256, verifyError: null },
    ],
  }

  it('gives support the issuer, fingerprint and address to compare with the real certificate', () => {
    expect(buildFeedbackToolRouteCertificateLines(failure)).toEqual([
      '工具线路证书没过: 线路2，2026-10-13T08:00:00.000Z，标签 normal（解析到的是星芒的地址）',
      `收到的证书 1: 连 192.0.2.10，颁发者 CN=Some Firewall CA, O=Firewall，证书名 CN=xm-direct.solov.cc，SHA-256 ${fingerprint256}，Node 校验 UNABLE_TO_GET_ISSUER_CERT_LOCALLY`,
      `收到的证书 2: 连 192.0.2.11，颁发者 （空），证书名 （空），SHA-256 ${fingerprint256}，Node 校验 通过`,
    ])
    const { label: _label, ...unlabelled } = failure
    expect(buildFeedbackToolRouteCertificateLines({ ...unlabelled, line: 'primary' })[0]).toBe('工具线路证书没过: 线路1，2026-10-13T08:00:00.000Z')
    expect(buildFeedbackToolRouteCertificateLines({ ...failure, certificates: [] })).toEqual([])
    expect(buildFeedbackToolRouteCertificateLines(null)).toEqual([])
  })

  it('prints them right under the tool line', () => {
    const lines = buildFeedbackRuntimeLines({ snapshot: null, platform: 'win32', executionMode: null, toolRoute: '线路2', toolRouteCertificate: failure, appDirectory: null, dataDirectory: null, managedDirectory: null, locale: null, timeZone: null })
    const at = lines.indexOf('工具线路: 线路2')
    expect(lines[at + 1]).toMatch(/^工具线路证书没过: 线路2/)
    expect(lines[at + 2]).toMatch(/^收到的证书 1: 连 192\.0\.2\.10/)
  })
})
