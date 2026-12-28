import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { providerIds, type ProviderId } from '../catalog'
import type { NativeConfigInspection } from '../config-files'
import { MAX_NATIVE_CONFIG_BYTES } from '../config-files-context'
import { providerRoots, removeTemporaryHomes, temporaryHome } from '../config-files.test-support'
import { buildCrashReportEnvelope, buildCrashReportEvent } from '../crash-report'
import { createCrashReporter } from '../crash-reporter'
import { createBundleRedactor } from '../diagnostic-bundle/redactor'
import type { DiagnosticsDependencies, DiagnosticsReport } from '../diagnostics'
import { readCrashReportRedaction, redactDiagnosticText } from '../diagnostics-redaction'
import { buildFeedbackSelfCheckLines } from '../feedback-self-check'
import { rootedMainServiceOptions } from '../main-service-options'
import type { RuntimeLogStore } from '../runtime-log'
import type { SystemSnapshot } from '../system-service'
import { createDiagnostics, inspectConfiguredApiKeys, type DiagnosticsWiringOptions } from './diagnostics'

const mocks = vi.hoisted(() => ({
  inspectProviderConfig: vi.fn(),
  runDiagnostics: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getVersion: () => '0.0.0', getPath: () => '/tmp', runningUnderARM64Translation: false, getLocale: () => 'zh-CN' },
  session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
}))
vi.mock('../config-files', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config-files')>(),
  inspectProviderConfig: mocks.inspectProviderConfig,
}))
vi.mock('../diagnostics', async (importOriginal) => ({
  ...await importOriginal<typeof import('../diagnostics')>(),
  runDiagnostics: mocks.runDiagnostics,
}))

function create(overrides: Partial<DiagnosticsWiringOptions> = {}) {
  const runtimeLog = {
    log: vi.fn(),
    exception: vi.fn(),
    attachEnvironmentDescriber: vi.fn(),
    attachFeedbackRedaction: vi.fn(),
    attachHostDescriber: vi.fn(),
    attachSelfCheckDescriber: vi.fn(),
  }
  // Nothing here runs a diagnosis or a connection check, so the services the
  // checks would call stay empty: a call into one of them fails the test.
  const diagnostics = createDiagnostics({
    routes: {} as DiagnosticsWiringOptions['routes'],
    systemService: {} as DiagnosticsWiringOptions['systemService'],
    rootedOptions: {} as DiagnosticsWiringOptions['rootedOptions'],
    codexContext: {} as DiagnosticsWiringOptions['codexContext'],
    managerDataDirectory: '/tmp/xingmang-diagnostics-test',
    windowsCliExecution: { mode: 'same-user', elapsedMs: 0 } as DiagnosticsWiringOptions['windowsCliExecution'],
    readAccelerationBundleStatus: async () => null,
    accelerationRunning: async () => false,
    readDocumentsDirectory: () => null,
    runtimeLog: runtimeLog as unknown as RuntimeLogStore,
    readBillingAccountScope: () => 'xm-account:1',
    ...overrides,
  })
  return { diagnostics, runtimeLog }
}

describe('diagnostics wiring', () => {
  it('omits legacy write probes on startup scan misses and manual checks, keeping the manual shell path', async () => {
    const readDocumentsDirectory = vi.fn(() => '/fixture/Documents')
    const { diagnostics } = create({ ...runnable(), readDocumentsDirectory })
    const runs: DiagnosticsDependencies[] = []
    const check = async (dependencies: DiagnosticsDependencies) => {
      runs.push(dependencies)
      return leakyReport()
    }
    mocks.runDiagnostics.mockImplementationOnce(check).mockImplementationOnce(check)

    await diagnostics.diagnosticsService.run({ reuseRecentScan: true })
    expect(readDocumentsDirectory).not.toHaveBeenCalled()
    await diagnostics.diagnosticsService.run()

    expect(runs).toHaveLength(2)
    for (const run of runs) {
      expect(run.probeAiOutput).toBeUndefined()
      expect(run.aiOutputPlacement).toBeUndefined()
      expect(run.documentsDirectory).toBeUndefined()
      expect(run.userDataDirectory).toBe('/tmp')
    }
    expect(runs[0].shellDocumentsDirectory).toBeUndefined()
    expect(runs[1].shellDocumentsDirectory).toBe('/fixture/Documents')
  })

  it('keeps the newer report when an older check finishes after it', async () => {
    const { diagnostics } = create(runnable())
    const older = { ...leakyReport(), generatedAt: 'older' }
    const newer = { ...leakyReport(), generatedAt: 'newer' }
    mocks.runDiagnostics.mockReset()
    let finishOlder: (report: DiagnosticsReport) => void = () => undefined
    mocks.runDiagnostics
      .mockImplementationOnce(() => new Promise<DiagnosticsReport>((resolve) => { finishOlder = resolve }))
      .mockResolvedValueOnce(newer)
    const stopped = diagnostics.diagnosticsService.run()
    await vi.waitFor(() => expect(mocks.runDiagnostics).toHaveBeenCalledOnce())
    await diagnostics.diagnosticsService.run()
    finishOlder(older)
    await stopped
    expect(diagnostics.latestReport()?.generatedAt).toBe('newer')
  })

  it('has nothing to export or report before the first diagnosis', () => {
    const { diagnostics } = create()
    expect(() => diagnostics.diagnosticsService.exportLatest()).toThrow('请先运行一次健康诊断')
    expect(diagnostics.diagnosticsService.hasSelfCheckResult()).toBe(false)
  })

  it('refuses a paid Codex probe confirmed for another account', () => {
    const { diagnostics } = create()
    expect(() => diagnostics.diagnosticsService.probeCodexResponses('xm-account:2')).toThrow('当前账号已变更，请重新勾选确认后再检测')
  })

  it('attaches the three feedback sections without reading the scan snapshot until a report is built', async () => {
    const { diagnostics, runtimeLog } = create()
    const latestTraySystem = vi.fn((): SystemSnapshot | null => null)
    const readPrivacySwitches = vi.fn(() => ({ crashReporting: true, anonymousUsage: false }))
    diagnostics.attachFeedbackDescribers({ latestTraySystem, readPrivacySwitches })
    expect(runtimeLog.attachEnvironmentDescriber).toHaveBeenCalledTimes(1)
    expect(runtimeLog.attachHostDescriber).toHaveBeenCalledTimes(1)
    expect(runtimeLog.attachSelfCheckDescriber).toHaveBeenCalledTimes(1)
    expect(latestTraySystem).not.toHaveBeenCalled()
    // 开关跟扫描快照一样，生成报告时才问：设置里刚关掉的，下一份报告就写「关」。
    expect(readPrivacySwitches).not.toHaveBeenCalled()

    const [describeSelfCheck] = runtimeLog.attachSelfCheckDescriber.mock.calls[0] as [() => Promise<string[]>]
    expect(await describeSelfCheck()).toEqual(buildFeedbackSelfCheckLines({ report: null, readConnection: () => null, now: new Date() }))
  })
})

// Plain words on purpose: the generic secret shapes leave them alone, so only
// the per-tool Key list can hide them.
const keys: Record<ProviderId, string> = {
  claude: 'claude-plain-key-one',
  codex: 'codex-plain-key-two',
  grok: 'grok-plain-key-three',
  gemini: '',
}
const roots = { userHome: '/home/customer', codexHome: '/home/customer/.codex' }

function useConfigs(unreadable: ProviderId[]): void {
  mocks.inspectProviderConfig.mockImplementation((provider: ProviderId) => {
    if (unreadable.includes(provider)) throw new Error('配置文件位置不安全，已拒绝读取')
    return { apiKey: keys[provider] } as unknown as NativeConfigInspection
  })
}

// Every item pretends a Key slipped into its text, so the export has to hide
// each one no matter which read found it.
function leakyReport(): DiagnosticsReport {
  const items: DiagnosticsReport['items'] = (['claude', 'codex', 'grok'] as const).map((provider) => ({
    code: `CONFIG_${provider.toUpperCase()}`,
    title: `${provider} 连接设置`,
    state: 'pass',
    summary: `读到 ${keys[provider]}`,
    durationMs: 1,
  }))
  return { version: 1, generatedAt: '2026-11-20T00:00:00.000Z', durationMs: 3, counts: { pass: 3, warn: 0, fail: 0, error: 0 }, items }
}

function runnable(): Partial<DiagnosticsWiringOptions> {
  // A site that is neither account site keeps the line-switching wiring out of the run.
  const site = { id: 'custom', providerBaseUrls: {} }
  return {
    routes: { relayRouting: { resolve: () => site }, toolRouting: { resolve: () => site } } as unknown as DiagnosticsWiringOptions['routes'],
    systemService: { readStoredConfig: () => ({}), recentScan: () => null, inspectWindowsProcessor: async () => null } as unknown as DiagnosticsWiringOptions['systemService'],
    rootedOptions: {
      diagnostics: { providerRoots: roots, env: {} },
      system: { providerRoots: roots },
      diagnosticExport: roots,
    } as unknown as DiagnosticsWiringOptions['rootedOptions'],
  }
}

// Reads every tool's config the way the real run does: a tool that cannot be
// read only fails its own check.
async function runOnce(diagnostics: ReturnType<typeof create>['diagnostics'], unreadable: ProviderId[]): Promise<void> {
  useConfigs(unreadable)
  mocks.runDiagnostics.mockImplementationOnce(async (dependencies: DiagnosticsDependencies) => {
    for (const provider of providerIds) {
      try {
        dependencies.inspectProvider?.(provider, roots)
      } catch {
        // surfaces as that tool's own error item in the real run
      }
    }
    return leakyReport()
  })
  await diagnostics.diagnosticsService.run()
}

function unreadableWarnings(runtimeLog: ReturnType<typeof create>['runtimeLog']) {
  return runtimeLog.log.mock.calls.filter(([level, , event]) => level === 'warn' && event === 'sensitive-keys.unreadable')
}

describe('diagnostics export with an unreadable tool config', () => {
  beforeEach(() => {
    mocks.inspectProviderConfig.mockReset()
    mocks.runDiagnostics.mockReset()
  })

  const runtime = {
    release: 'fixture', dist: 'win32-x64', environment: 'testing', homeDirectory: roots.userHome,
    appVersion: '1.0.0', electronVersion: '45.0.0', nodeVersion: '22.0.0', osPlatform: 'win32', osRelease: '10.0', arch: 'x64',
  }
  const input = { mechanism: 'renderer-error', source: 'renderer', error: '读取失败 ' + keys.claude } as const

  describe.each(['startup', 'running'] as const)('automatic reports during %s', (stage) => {
    afterEach(removeTemporaryHomes)

    async function fixture() {
      const { inspectProviderConfig, providerConfigPaths } = await vi.importActual<typeof import('../config-files')>('../config-files')
      const home = providerRoots(fs.realpathSync.native(temporaryHome()))
      const codexContext = { ...home, codexEnv: {} }
      mocks.inspectProviderConfig.mockImplementation(inspectProviderConfig)
      const readRedaction = stage === 'startup'
        ? () => readCrashReportRedaction(inspectProviderConfig, home)
        : create({ codexContext, rootedOptions: rootedMainServiceOptions(codexContext) }).diagnostics.crashReportRedaction
      const environment = { ...runtime, homeDirectory: home.userHome, readRedaction }
      const sent: string[] = []
      const failures: string[] = []
      const reporter = createCrashReporter({
        runtime: environment, dsn: 'https://example123@o88.ingest.sentry.io/88', clientName: 'fixture', isEnabled: () => true,
        fetchImpl: async (_, init) => { sent.push(String(init.body)); return new Response('') },
        onSendFailure: (error) => failures.push(String(error)),
      })
      function write(provider: ProviderId, content: string | Buffer, index = 0): void {
        const file = providerConfigPaths(provider, home)[index]
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, content)
      }
      return { environment, reporter, sent, failures, write, inspect: (provider: ProviderId) => inspectProviderConfig(provider, home) }
    }

    it('allows absent and readable keyless files and masks a configured value', async () => {
      const { reporter, sent, failures, write } = await fixture()
      reporter.report({ ...input, error: '首次启动' })
      await reporter.flush()
      write('codex', '{"auth_mode":"chatgpt"}', 1)
      write('grok', '[cli]\ninstaller = "npm"\n')
      write('gemini', 'OTHER=1\n', 1)
      write('claude', JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: keys.claude } }))
      reporter.report(input)
      await reporter.flush()
      expect(failures).toEqual([])
      expect(sent).toHaveLength(2)
      expect(sent[1]).toContain('读取失败 [REDACTED]')
      expect(sent[1]).not.toContain(keys.claude)
    })

    it('rejects an oversized file at assembly even if it is repaired before sending', async () => {
      const { reporter, sent, failures, write, inspect } = await fixture()
      write('claude', JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: keys.claude } }) + ' '.repeat(MAX_NATIVE_CONFIG_BYTES))
      // Manual diagnostics stay best-effort, so an empty API key alone cannot authorize a send.
      expect(inspect('claude')).toMatchObject({ exists: true, apiKey: '' })
      reporter.report(input)
      write('claude', '{}')
      await reporter.flush()
      expect(sent.length).toBe(0)
      expect(failures).toEqual(['Error: 错误报告未通过发送前检查，已取消发送。'])
    })

    it('rejects a broken auth file appearing between assembly and send', async () => {
      const { reporter, sent, failures, write } = await fixture()
      reporter.report(input)
      expect(failures).toEqual([])
      write('codex', '{"OPENAI_API_KEY":"' + keys.claude + '"', 1)
      await reporter.flush()
      expect(sent.length).toBe(0)
      expect(failures).toEqual(['Error: 错误报告未通过发送前检查，已取消发送。'])
    })

    it('stops on invalid bytes even when another tool has a readable key', async () => {
      const { environment, write } = await fixture()
      write('claude', JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: keys.claude } }))
      write('gemini', Buffer.from([0xff]), 1)
      expect(() => buildCrashReportEvent(input, environment, new Date())).toThrow(/发送前检查/)
    })

    it('rejects unreadable TOML with random inputs even without a tool-specific syntax warning', async () => {
      const { environment, write, inspect } = await fixture()
      fc.assert(fc.property(fc.nat(), (number) => {
        // Mixed arrays are newer TOML syntax. The local parser cannot recover the configured value.
        const marker = 'fixture' + number
        write('grok', 'mix = [1, "x"]\n[models]\ndefault = "fixture"\n[model.fixture]\napi_key = "' + marker + '"\n')
        expect(inspect('grok').configBroken).toBeUndefined()
        expect(() => buildCrashReportEvent({ ...input, error: marker }, environment, new Date())).toThrow(/发送前检查/)
      }), { numRuns: 8 })
    })
  })

  it('uses the startup reader before the diagnostics service exists and stops on unavailable checks', () => {
    const environment = { ...runtime, readRedaction: () => readCrashReportRedaction(mocks.inspectProviderConfig, roots) }
    useConfigs([])
    const event = buildCrashReportEvent(input, environment, new Date())
    expect(event.exception.values[0].value).toBe('读取失败 [REDACTED]')
    useConfigs(['codex'])
    expect(() => buildCrashReportEnvelope(event, new Date())).toThrow(/发送前检查/)
    expect(() => buildCrashReportEvent(input, environment, new Date())).toThrow(/发送前检查/)
  })

  it('includes known diagnostic values and fresh configuration with random inputs', async () => {
    const { diagnostics } = create({ ...runnable(), codexContext: { ...roots, codexEnv: {} } })
    await runOnce(diagnostics, [])
    const environment = { ...runtime, readRedaction: diagnostics.crashReportRedaction }
    fc.assert(fc.property(fc.nat(), (number) => {
      const mark = 'fixtureWord' + number
      mocks.inspectProviderConfig.mockReturnValue({ apiKey: mark })
      const event = buildCrashReportEvent({ ...input, context: '打开失败 ' + mark }, environment, new Date())
      const envelope = buildCrashReportEnvelope(event, new Date())
      expect(envelope).toContain('读取失败')
      expect(envelope).toContain('打开失败')
      expect(envelope).not.toContain(keys.claude)
      expect(envelope).not.toContain(mark)
    }), { numRuns: 12 })
  })

  it('checks crash payloads and the actual outgoing envelope against the same context as diagnostics', async () => {
    const { diagnostics } = create({ ...runnable(), codexContext: { ...roots, codexEnv: {} } })
    useConfigs([])
    const check = createBundleRedactor({ ...roots, identityNames: [], secrets: diagnostics.redactionSecrets() })
    const environment = { ...runtime, readRedaction: diagnostics.crashReportRedaction }
    const sent: string[] = []
    const reporter = createCrashReporter({
      runtime: environment, dsn: 'https://example123@o88.ingest.sentry.io/88', clientName: 'fixture', isEnabled: () => true,
      fetchImpl: async (_, init) => { sent.push(String(init.body)); return new Response('') },
    })
    reporter.report(input)
    await reporter.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('读取失败')
    expect(check.isClean(sent[0].split('\n')[2])).toBe(true)
    const event = buildCrashReportEvent(input, environment, new Date())
    expect(check.isClean(JSON.stringify(event))).toBe(true)
    expect(JSON.stringify(event)).not.toContain(keys.claude)
  })

  it('rechecks changes to the diagnostic context before sealing an existing crash event', () => {
    const { diagnostics } = create({ ...runnable(), codexContext: { ...roots, codexEnv: {} } })
    useConfigs([])
    const environment = { ...runtime, readRedaction: diagnostics.crashReportRedaction }
    const event = buildCrashReportEvent({ ...input, error: '读取失败 differentFixtureValue' }, environment, new Date())
    mocks.inspectProviderConfig.mockReturnValue({ apiKey: 'differentFixtureValue' })
    expect(() => buildCrashReportEnvelope(event, new Date())).toThrow(/发送前检查/)
  })

  it('supplies the report writer with a fresh privacy context only on demand', async () => {
    const { diagnostics, runtimeLog } = create({ ...runnable(), codexContext: { ...roots, codexEnv: {} } })
    await runOnce(diagnostics, [])
    mocks.inspectProviderConfig.mockClear()
    diagnostics.attachFeedbackDescribers({ latestTraySystem: () => null, readPrivacySwitches: () => ({ crashReporting: true, anonymousUsage: false }) })
    expect(runtimeLog.attachFeedbackRedaction).toHaveBeenCalledOnce()
    const [read] = runtimeLog.attachFeedbackRedaction.mock.calls[0] as [(cachedOnly?: boolean) => { secrets: readonly string[] }]
    const cached = runtimeLog.attachFeedbackRedaction.mock.calls[0][1]
    expect(cached).toBeTypeOf('function')
    expect(cached()).toEqual(read(true))
    expect(read(true).secrets).toContain(keys.claude)
    expect(mocks.inspectProviderConfig).not.toHaveBeenCalled()
    fc.assert(fc.property(fc.nat(), (index) => {
      const marker = 'synthetic-value-' + index
      mocks.inspectProviderConfig.mockImplementation(() => ({ apiKey: marker }))
      const context = read()
      expect(context).toMatchObject(roots)
      expect(context.secrets).toContain(marker)
      expect(context.secrets).toContain(keys.claude)
      const reads = mocks.inspectProviderConfig.mock.calls.length
      expect(cached()).toEqual(read(true))
      expect(mocks.inspectProviderConfig).toHaveBeenCalledTimes(reads)
      expect(read(true).secrets).toContain(marker)
    }), { numRuns: 20 })
  })

  it('keeps the other tools\' Keys when one tool\'s config cannot be read', () => {
    const result = inspectConfiguredApiKeys((provider) => {
      if (provider === 'codex') throw new Error('denied')
      return keys[provider]
    })
    expect(result.values).toEqual([keys.claude, keys.grok])
    expect(result.unreadable.map((entry) => entry.provider)).toEqual(['codex'])
  })

  it('exports the finished report with every item when a config turns unreadable, still hiding every Key', async () => {
    expect(keys.codex).toBe(redactDiagnosticText(keys.codex))
    const { diagnostics, runtimeLog } = create(runnable())
    // Grok cannot be read during the run; Codex stops being readable afterwards.
    await runOnce(diagnostics, ['grok'])
    useConfigs(['codex'])

    const exported = diagnostics.diagnosticsService.exportLatest()

    for (const item of leakyReport().items) expect(exported).toContain(item.title)
    // Codex is hidden by what the run read, Grok by what the export reads now.
    for (const key of [keys.claude, keys.codex, keys.grok]) expect(exported).not.toContain(key)
    expect(unreadableWarnings(runtimeLog)).toHaveLength(1)
    expect(unreadableWarnings(runtimeLog)[0][4]).toMatchObject({ provider: 'codex', purpose: 'export' })
  })

  it('keeps the feedback self-check section and reads the configs once per report', async () => {
    const { diagnostics, runtimeLog } = create(runnable())
    await runOnce(diagnostics, [])
    useConfigs(['codex'])
    diagnostics.attachFeedbackDescribers({ latestTraySystem: () => null, readPrivacySwitches: () => ({ crashReporting: true, anonymousUsage: false }) })
    mocks.inspectProviderConfig.mockClear()

    const [describeSelfCheck] = runtimeLog.attachSelfCheckDescriber.mock.calls[0] as [() => Promise<string[]>]
    const text = (await describeSelfCheck()).join('\n')

    for (const item of leakyReport().items) expect(text).toContain(item.title)
    for (const key of [keys.claude, keys.codex, keys.grok]) expect(text).not.toContain(key)
    expect(mocks.inspectProviderConfig).toHaveBeenCalledTimes(providerIds.length)
    expect(unreadableWarnings(runtimeLog)).toHaveLength(1)
    expect(unreadableWarnings(runtimeLog)[0][4]).toMatchObject({ provider: 'codex', purpose: 'feedback' })
  })
})
