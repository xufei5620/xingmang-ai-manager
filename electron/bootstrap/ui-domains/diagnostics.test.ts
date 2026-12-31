import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as bundleRedaction from '../../diagnostic-bundle/redactor'
import type { DiagnosticItem, DiagnosticsProgress, DiagnosticsReport } from '../../diagnostics'
import type { RuntimeLogEntry } from '../../runtime-log'
import { createRelayEndpointRoutingSnapshot, sub2ApiSupportServiceUrl, supportServiceUrl } from '../../relay-sites'
import * as localData from '../../safe-local-data'
import { clearStaleUserProxyVariables } from '../../stale-proxy-environment'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { DiagnosticsDomainEvent, DiagnosticsDomainService } from '../../ui-bridge/core/diagnostics-contract'
import { diagnosticsDomain, parseSupportDraft } from '../../ui-bridge/domains/diagnostics'
import type { UiSupportHost } from '../ui-support-host'
import { createDiagnosticsRuntime, readInstallPercent, resolveExportPath } from './diagnostics'
import type { UiDomainEnvironment } from './types'

const relayKey = 'sk-test-0123456789abcdefABCDEF'
const directories: string[] = []
const screenshotPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const decode = vi.hoisted(() => vi.fn(() => ({ isEmpty: (): boolean => false, toPNG: () => Buffer.from('normalized') })))

const protection = vi.hoisted(() => ({ available: true, encrypt: vi.fn((text: string) => Buffer.from(Buffer.from(text).toString('hex'))) }))
vi.mock('electron', () => ({
  nativeImage: { createFromBuffer: decode },
  safeStorage: {
    isEncryptionAvailable: () => protection.available,
    encryptString: protection.encrypt,
    decryptString: (bytes: Buffer) => Buffer.from(bytes.toString(), 'hex').toString(),
  },
}))

afterEach(() => {
  decode.mockReset()
  protection.available = true
  protection.encrypt.mockClear()
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function item(code: string, overrides: Partial<DiagnosticItem> = {}): DiagnosticItem {
  return { code, title: code, state: 'pass', summary: '正常', durationMs: 1, ...overrides }
}

function report(items: DiagnosticItem[]): DiagnosticsReport {
  return { version: 1, generatedAt: '2026-12-26T11:00:00.000Z', durationMs: 1, counts: { pass: 0, warn: 0, fail: 0, error: 0 }, items }
}

const dotenv = item('CODEX_DOTENV', { state: 'warn', summary: '有额外设置', details: { fix: 'set-aside-codex-dotenv' } })
const overrides = item('PROVIDER_ENVIRONMENT_OVERRIDE', { state: 'fail', details: { fix: 'clear-user-overrides' } })
const proxy = item('PROXY_ENVIRONMENT', { state: 'warn', details: { fix: 'clear-user-proxy' } })

function logEntry(id: string, overridden: Partial<RuntimeLogEntry> = {}): RuntimeLogEntry {
  return { id, timestamp: `2026-12-26T11:00:0${id}.000Z`, level: 'info', source: 'install', event: 'x', message: `第 ${id} 条`, detail: null, ...overridden }
}

const chatEntry = logEntry('9', { source: 'chat', event: 'chat.failed', level: 'error', message: '客户写的原话', detail: { prompt: '客户写的原话', status: 500 } })

interface FixtureOptions {
  readonly directory?: string
  readonly checkOnStartup?: boolean
  readonly startupQuiet?: Promise<void>
}

function createFixture(overridden: Partial<UiSupportHost> = {}, lease: UiAccountLease | null = { siteId: 'xm', userId: 7, sessionRevision: 1 }, platform: NodeJS.Platform = 'win32', { checkOnStartup = false, startupQuiet = Promise.resolve(), directory }: FixtureOptions = {}) {
  const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-support-'))
  directories.push(downloads)
  const support: UiSupportHost = {
    appVersion: '1.0.0',
    packageSite: 'xm',
    systemName: async () => 'Windows 11',
    osRelease: '10.0.26100',
    arch: 'x64',
    userHome: 'C:\\Users\\Alice',
    codexHome: 'C:\\Users\\Alice\\.codex',
    identityNames: ['Alice'],
    redactionSecrets: () => [relayKey],
    runCheck: vi.fn(async () => report([dotenv, overrides, item('DISK_SPACE')])),
    latestReport: () => null,
    forgetReport: vi.fn(),
    fix: vi.fn(async (_kind, onMoved) => {
      onMoved?.({ source: 'a', target: 'b' })
      return { fixed: 1, machineRemaining: false }
    }),
    restoreSetAside: vi.fn(async () => undefined),
    clearStaleProxy: vi.fn(async () => ({ cleared: [], machineRemaining: false })),
    readLogs: async () => [logEntry('1'), logEntry('2', { message: `失败 C:\\Users\\Alice\\a.txt ${relayKey}`, level: 'error', detail: { path: 'C:\\Users\\Alice\\b.txt', stack: 'x' } }), logEntry('3', { level: 'debug' })],
    buildFeedbackReport: async (describeEntry) => `报告 ${relayKey} C:\\Users\\Alice\n${describeEntry(chatEntry)}`,
    openLogFolder: vi.fn(async () => undefined),
    readServiceStatus: async () => ({ maintenance: null }),
    openExternal: vi.fn(async () => undefined),
    downloadsDirectory: () => downloads,
    revealFile: vi.fn(async () => undefined),
    confirm: vi.fn(async () => true),
    captureWindow: async () => Buffer.from('png'),
    linuxDesktop: async () => null,
    copy: vi.fn(async (_text: string, image?: Buffer) => image !== undefined),
    ...overridden,
  }
  const account = { lease }
  const systemService = {
    readStoredConfig: () => ({ runDiagnosticsOnStartup: checkOnStartup }),
    installPythonRuntime: vi.fn(async (target: { send(channel: string, payload: unknown): void }) => {
      target.send('runtime:python-install-progress', { percent: 40, message: 'C:\\Users\\Alice' })
      return { installed: true }
    }),
    installCli: vi.fn(async () => undefined),
    installNodeRuntime: vi.fn(async () => ({ installed: true })),
  }
  const runtime = createDiagnosticsRuntime({
    userDataDirectory: directory ?? downloads,
    captureAccount() {
      const current = account.lease
      return current && { lease: current, isCurrent: () => account.lease === current }
    },
    support,
    systemService,
    platform,
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    readAccountLease: () => account.lease,
    accountSessionReady: Promise.resolve(),
    hostOptions: { startupQuiet: { active: () => false, whenOver: () => startupQuiet } },
  } as unknown as UiDomainEnvironment)
  const events: DiagnosticsDomainEvent[] = []
  runtime.service.subscribe((event) => events.push(event))
  const settled = (count = 1) => vi.waitFor(() => {
    const found = events.filter((event) => event.type === 'action-settled')
    expect(found).toHaveLength(count)
    return found[count - 1]
  })
  const state = async () => {
    const result = await runtime.service.getCheckState()
    if (!result.ok) throw new Error('no state')
    return result.data
  }
  const check = async () => {
    await runtime.service.startCheck()
    await vi.waitFor(async () => expect((await state()).run.status).toBe('done'))
  }
  return { runtime, account, service: runtime.service, support, systemService, downloads, events, settled, state, check }
}

describe('diagnostics domain', () => {
  it('counts all completed probes even when a check has no applicable report row', async () => {
    const fixture = createFixture({ runCheck: async (_options, progress) => {
      progress?.({ completed: 0, total: 29, title: '磁盘空间' })
      progress?.({ completed: 29, total: 29, title: '安全证书' })
      return report(Array.from({ length: 28 }, (_, i) => item(`check-${i}`)))
    } }, null, 'darwin')
    await fixture.check()
    expect(fixture.events).toContainEqual(expect.objectContaining({
      type: 'check-changed', state: expect.objectContaining({ run: expect.objectContaining({ status: 'running', total: 29 }) }),
    }))
    expect((await fixture.state()).run).toMatchObject({ status: 'done', total: 29 })
  })

  it('uses the new report when the next check sends no progress', async () => {
    const fixture = createFixture()
    await fixture.check()
    expect((await fixture.state()).run).toMatchObject({ status: 'done', total: 3 })
  })

  it('sorts a finished check into problems, optional tools and healthy items', async () => {
    const fixture = createFixture({ runCheck: async () => report([
      item('RUNTIME_NPM', { state: 'fail', details: { installed: false } }),
      item('RUNTIME_NODE', { state: 'fail', details: { installed: false } }),
      item('RUNTIME_PYTHON', { title: 'Python', state: 'warn', details: { installed: false } }),
      item('XINGMANG_NETWORK', { title: '星芒 AI 网络', state: 'fail', summary: '请检查网络' }),
      dotenv,
      item('DISK_SPACE', { title: '磁盘空间', summary: '剩余 10 GB' }),
    ]) })
    await fixture.check()
    const state = await fixture.state()
    expect(state.issues.map(({ id, fixable }) => [id, fixable])).toEqual([['node', true], ['codex-dotenv', true], ['xingmang-network', false]])
    expect(state.issues[2]).toMatchObject({ title: '星芒 AI 网络', remedy: '请检查网络' })
    expect(state.optional).toEqual([{ id: 'python', name: 'Python', status: { kind: 'missing' } }])
    expect(state.healthy).toEqual([{ id: 'disk', name: '磁盘空间', detail: '剩余 10 GB' }])
  })

  it('drops the result of a check the customer stopped', async () => {
    let finish!: (value: DiagnosticsReport) => void
    let progress!: (value: DiagnosticsProgress) => void
    const fixture = createFixture({ runCheck: (_options, onProgress) => {
      progress = onProgress!
      return new Promise((resolve) => { finish = resolve })
    } })
    await fixture.service.startCheck()
    progress({ completed: 3, total: 9, title: '磁盘空间' })
    await fixture.service.stopCheck()
    finish(report([dotenv]))
    await Promise.resolve()
    expect(await fixture.state()).toMatchObject({ run: { status: 'stopped', completed: 3, total: 9 }, issues: [] })
  })

  it('counts a fix only after the item was checked again, and can undo it', async () => {
    const runCheck = vi.fn(async (options: { onlyCodes?: readonly string[] }) => report(options.onlyCodes ? [item('CODEX_DOTENV')] : [dotenv]))
    const fixture = createFixture({ runCheck })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'codex-dotenv' })
    expect(await fixture.settled()).toMatchObject({ ok: true })
    expect(runCheck).toHaveBeenLastCalledWith({ onlyCodes: ['CODEX_DOTENV'] })
    expect(await fixture.state()).toMatchObject({ issues: [], fixed: [{ id: 'codex-dotenv', undoable: true }], healthy: [] })

    runCheck.mockImplementation(async () => report([dotenv]))
    await fixture.service.undoFix({ issueId: 'codex-dotenv' })
    expect(await fixture.settled(2)).toMatchObject({ ok: true })
    expect(fixture.support.restoreSetAside).toHaveBeenCalledWith({ source: 'a', target: 'b' })
    expect(await fixture.state()).toMatchObject({ issues: [{ id: 'codex-dotenv' }], fixed: [] })
  })

  it('checks npm again together with Node.js, so its old failure does not come back as a new problem', async () => {
    const node = item('RUNTIME_NODE', { state: 'fail', details: { installed: false } })
    const npm = item('RUNTIME_NPM', { state: 'fail', details: { installed: false } })
    const runCheck = vi.fn(async (options: { onlyCodes?: readonly string[] }) => (
      report(options.onlyCodes ? [item('RUNTIME_NODE'), item('RUNTIME_NPM')].filter(({ code }) => options.onlyCodes?.includes(code)) : [node, npm])
    ))
    const fixture = createFixture({ runCheck })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'node' })
    expect(await fixture.settled()).toMatchObject({ ok: true })
    expect(fixture.systemService.installNodeRuntime).toHaveBeenCalledOnce()
    expect(await fixture.state()).toMatchObject({ issues: [], fixed: [{ id: 'node' }] })
  })

  it.each([
    ['sign-in', null, { siteId: 'xm', userId: 7, sessionRevision: 1 }],
    ['expiry', { siteId: 'xm', userId: 7, sessionRevision: 1 }, null],
    ['user switch', { siteId: 'xm', userId: 7, sessionRevision: 1 }, { siteId: 'xm', userId: 8, sessionRevision: 2 }],
    ['site switch', { siteId: 'xm', userId: 7, sessionRevision: 1 }, { siteId: 'api', userId: 7, sessionRevision: 2 }],
  ] as const)('does not confirm a fix after %s during its recheck', async (_reason, previous, lease) => {
    let finish!: (report: DiagnosticsReport) => void
    const fixture = createFixture({
      runCheck: async ({ onlyCodes }) => onlyCodes ? new Promise<DiagnosticsReport>((resolve) => { finish = resolve }) : report([dotenv]),
    }, previous)
    await fixture.check()
    const started = await fixture.service.fixIssue({ issueId: 'codex-dotenv' })
    if (!started.ok) throw new Error('repair did not start')
    await vi.waitFor(() => expect(finish).toBeDefined())
    fixture.account.lease = lease
    fixture.runtime.accountChanged?.({ previous, lease, userChanged: true })
    const reset = await fixture.state()
    expect(reset).toMatchObject({ run: { status: 'idle' }, issues: [], fixed: [], healthy: [] })
    finish(report([item('CODEX_DOTENV')]))
    expect(await fixture.settled()).toEqual({
      type: 'action-settled', actionId: started.data.actionId, ok: false, customerMessage: '登录状态已变化，请重新检测确认',
    })
    expect(await fixture.state()).toEqual(reset)
    expect(await fixture.service.startCheck()).toMatchObject({ ok: true })
  })

  it('continues a repair when the same customer renews their session', async () => {
    const fixture = createFixture({ runCheck: async ({ onlyCodes }) => report(onlyCodes ? [item('CODEX_DOTENV')] : [dotenv]) })
    await fixture.check()
    const previous = fixture.account.lease!
    const lease = { ...previous, sessionRevision: previous.sessionRevision + 1 }
    await fixture.service.fixIssue({ issueId: 'codex-dotenv' })
    fixture.account.lease = lease
    fixture.runtime.accountChanged?.({ previous, lease, userChanged: false })
    expect(await fixture.settled()).toMatchObject({ ok: true })
    expect(await fixture.state()).toMatchObject({ issues: [], fixed: [{ id: 'codex-dotenv' }] })
  })

  it('checks the repair owner again before announcing a successful result', async () => {
    const fixture = createFixture({ runCheck: async ({ onlyCodes }) => report(onlyCodes ? [item('CODEX_DOTENV')] : [dotenv]) })
    await fixture.check()
    fixture.service.subscribe((event) => {
      if (event.type !== 'check-changed' || !event.state.fixed.length) return
      const previous = fixture.account.lease
      fixture.account.lease = null
      fixture.runtime.accountChanged?.({ previous, lease: null, userChanged: true })
    })
    await fixture.service.fixIssue({ issueId: 'codex-dotenv' })
    expect(await fixture.settled()).toMatchObject({ ok: false, customerMessage: '登录状态已变化，请重新检测确认' })
    expect(await fixture.state()).toMatchObject({ run: { status: 'idle' }, issues: [], fixed: [], healthy: [] })
  })

  it('keeps the problem when it is still there after the fix', async () => {
    const fixture = createFixture({ runCheck: async () => report([dotenv]) })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'codex-dotenv' })
    expect(await fixture.settled()).toMatchObject({ ok: false, customerMessage: expect.stringContaining('仍然存在') })
    expect(await fixture.state()).toMatchObject({ issues: [{ id: 'codex-dotenv' }], fixed: [] })
  })

  it('keeps a moved file undoable when another warning of the same item remains', async () => {
    const leftovers = item('HOME_FOLDER_LEFTOVERS', { state: 'warn', summary: '说明和信任', details: { fix: 'set-aside-home-agents-md' } })
    const trustOnly = item('HOME_FOLDER_LEFTOVERS', { state: 'warn', summary: '信任整个个人文件夹' })
    const runCheck = vi.fn(async () => report([leftovers]))
    const fixture = createFixture({ runCheck })
    await fixture.check()
    runCheck.mockImplementation(async () => report([trustOnly]))
    await fixture.service.fixIssue({ issueId: 'home-folder-leftovers' })
    expect(await fixture.settled()).toMatchObject({ ok: true })
    const expected = { issues: [{ remedy: '信任整个个人文件夹', fixable: false }], fixed: [{ id: 'home-folder-leftovers', undoable: true }] }
    expect(await fixture.state()).toMatchObject(expected)
    await fixture.check()
    expect(await fixture.state()).toMatchObject(expected)
    await fixture.service.undoFix({ issueId: 'home-folder-leftovers' })
    expect(await fixture.settled(2)).toMatchObject({ ok: true })
    expect(fixture.support.restoreSetAside).toHaveBeenCalledWith({ source: 'a', target: 'b' })
  })

  it('deletes settings only after the customer agrees in a system dialog', async () => {
    const fixture = createFixture({ confirm: async () => false })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'provider-environment-override' })
    expect(await fixture.settled()).toEqual({ type: 'action-settled', actionId: expect.any(String), ok: false, canceled: true })
    expect(fixture.support.fix).not.toHaveBeenCalled()
  })

  it('does not apply a late approval to delete overrides after the account changes', async () => {
    let approve!: (agreed: boolean) => void
    const fixture = createFixture({ confirm: () => new Promise((resolve) => { approve = resolve }) })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'provider-environment-override' })
    const previous = fixture.account.lease
    fixture.account.lease = null
    fixture.runtime.accountChanged?.({ previous, lease: null, userChanged: true })
    approve(true)
    expect(await fixture.settled()).toMatchObject({ ok: false, customerMessage: '登录状态已变化，请重新检测确认' })
    expect(fixture.support.fix).not.toHaveBeenCalled()
    expect(fixture.support.runCheck).toHaveBeenCalledOnce()
  })

  it('asks once per proxy repair, leaves a declined issue pending and never sends addresses to the page', async () => {
    const user = { HTTP_PROXY: 'http://sample:private@127.0.0.1:7890/hidden?value=private', ALL_PROXY: 'socks5://localhost:1080' }
    const processEnv = { ...user }
    const cleared: string[] = []
    const confirm = vi.fn(async () => false)
    const runCheck = vi.fn(async (options: { onlyCodes?: readonly string[] }) => report(options.onlyCodes ? [item(proxy.code)] : [proxy, dotenv]))
    const fixture = createFixture({
      runCheck, confirm,
      clearStaleProxy: (ask) => clearStaleUserProxyVariables({
        platform: 'win32', processEnv, confirm: ask, probe: async () => false,
        run: async (_script, env) => {
          if (!env.XINGMANG_CLEAR_PROXY) return JSON.stringify({ user, machine: {} })
          cleared.push(env.XINGMANG_CLEAR_PROXY)
          return `cleared:${env.XINGMANG_CLEAR_PROXY}`
        },
      }),
    })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'proxy' })
    const outcome = await fixture.settled()
    expect(cleared).toEqual([])
    expect(outcome).toMatchObject({ ok: false, canceled: true })
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('清除以下失效的代理设置'),
      expect.stringMatching(/当前 Windows 用户[\s\S]*不能撤销[\s\S]*HTTP_PROXY.*127\.0\.0\.1:7890[\s\S]*ALL_PROXY.*localhost:1080/),
      '清除',
    )
    expect(JSON.stringify(confirm.mock.calls)).not.toMatch(/sample|private|hidden|value=/)
    expect(processEnv).toEqual(user)
    expect(runCheck).toHaveBeenCalledOnce()
    const state = await fixture.state()
    expect(state.fixed).toEqual([])
    expect(state.issues[0]).toMatchObject({ id: 'proxy', fixable: true, title: '另行设置的本机代理无法连接' })
    expect(state.issues[0].remedy).toContain('HTTP_PROXY、HTTPS_PROXY、ALL_PROXY')
    expect(state.issues[0].remedy).toMatch(/当前 Windows 用户.*不能撤销/)
    expect(state.issues[0].title).not.toContain('系统代理')

    confirm.mockResolvedValue(true)
    await fixture.service.fixIssue({ issueId: 'proxy' })
    expect(await fixture.settled(2)).toMatchObject({ ok: true })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(cleared).toEqual(['HTTP_PROXY;ALL_PROXY'])
    expect(runCheck).toHaveBeenLastCalledWith({ onlyCodes: ['PROXY_ENVIRONMENT'] })
    expect((await fixture.state()).fixed).toEqual([{ id: 'proxy', label: '已清除当前用户失效的代理设置', undoable: false }])
    expect(JSON.stringify(fixture.events)).not.toMatch(/sample|private|hidden|127\.0\.0\.1|localhost/)
  })

  it('keeps proxy cleanup single-flight and discards a late confirmation after switching accounts', async () => {
    let resolve!: (agreed: boolean) => void
    const confirm = vi.fn(() => new Promise<boolean>((done) => { resolve = done }))
    const fixture = createFixture({
      confirm, runCheck: async () => report([proxy]),
      clearStaleProxy: async (ask) => await ask('HTTP_PROXY = localhost:7890')
        ? { cleared: ['HTTP_PROXY'], machineRemaining: false }
        : { cleared: [], machineRemaining: false, canceled: true },
    })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'proxy' })
    expect(await fixture.service.fixIssue({ issueId: 'proxy' })).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(confirm).toHaveBeenCalledOnce()
    fixture.runtime.accountChanged?.({ lease: null, previous: null, userChanged: true })
    resolve(true)
    expect(await fixture.settled()).toMatchObject({ ok: false, canceled: true })
    expect(await fixture.state()).toMatchObject({ issues: [], fixed: [] })
  })

  it('does not claim to have cleared a setting that was already gone', async () => {
    const fixture = createFixture({ runCheck: async ({ onlyCodes }) => report(onlyCodes ? [item(proxy.code)] : [proxy]) })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'proxy' })
    expect(await fixture.settled()).toMatchObject({ ok: false, customerMessage: expect.stringContaining('本次未清除') })
    expect(fixture.support.confirm).not.toHaveBeenCalled()
    expect(await fixture.state()).toMatchObject({ issues: [], fixed: [] })
  })

  it('refuses a fix or an install the main process did not find itself', async () => {
    const fixture = createFixture()
    await fixture.check()
    for (const issueId of ['disk', 'constructor', 'unknown']) expect(await fixture.service.fixIssue({ issueId })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(await fixture.service.installOptional({ itemId: 'python' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(fixture.systemService.installPythonRuntime).not.toHaveBeenCalled()
  })

  it('does one change at a time', async () => {
    let finish!: () => void
    const fixture = createFixture({ fix: () => new Promise((resolve) => { finish = () => resolve({ fixed: 1, machineRemaining: false }) }) })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'codex-dotenv' })
    expect(await fixture.service.fixIssue({ issueId: 'provider-environment-override' })).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(await fixture.service.startCheck()).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(fixture.runtime.activeWork?.()).toContainEqual({ label: '修复', count: 1, mayCost: false, keepsRunning: 1 })
    finish()
    await fixture.settled()
  })

  it('reports install progress as a number only and shows the tool as installed', async () => {
    const fixture = createFixture({ runCheck: async () => report([item('RUNTIME_PYTHON', { title: 'Python', state: 'warn', details: { installed: false } })]) })
    await fixture.check()
    await fixture.service.installOptional({ itemId: 'python' })
    await fixture.settled()
    expect(fixture.events).toContainEqual({ type: 'check-changed', state: expect.objectContaining({ optional: [{ id: 'python', name: 'Python', status: { kind: 'installing', percent: 40 } }] }) })
    expect((await fixture.state()).optional).toEqual([{ id: 'python', name: 'Python', status: { kind: 'installed' } }])
    expect(JSON.stringify(fixture.events)).not.toContain('Alice')
  })

  it('offers no install button for a tool this computer cannot install', async () => {
    const missing = [item('RUNTIME_PYTHON', { state: 'warn', details: { installed: false } }), item('RUNTIME_GIT', { state: 'warn', details: { installed: false } })]
    for (const [platform, offered] of [['win32', ['python', 'git']], ['darwin', ['git']], ['linux', []]] as const) {
      const fixture = createFixture({ runCheck: async () => report(missing) }, undefined, platform)
      await fixture.check()
      const state = await fixture.state()
      expect(state.optional.map(({ id }) => id), platform).toEqual(offered)
      expect(state.issues, platform).toEqual([])
      expect(state.healthy, platform).toHaveLength(2 - offered.length)
      if (platform === 'win32') continue
      expect(await fixture.service.installOptional({ itemId: 'python' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
      expect(fixture.systemService.installPythonRuntime).not.toHaveBeenCalled()
    }
  })

  it('clears what belongs to the previous customer when the account changes', async () => {
    const fixture = createFixture()
    await fixture.check()
    const info = await fixture.service.createSupportReport()
    if (!info.ok) throw new Error('no report')
    fixture.runtime.accountChanged?.({ lease: null, previous: null, userChanged: false })
    expect((await fixture.state()).run.status).toBe('done')
    fixture.runtime.accountChanged?.({ lease: null, previous: null, userChanged: true })
    expect(await fixture.state()).toMatchObject({ run: { status: 'idle' }, issues: [], healthy: [] })
    expect(await fixture.service.copySupportMessage({ topic: 'problem', text: 'x', reportId: info.data.reportId, screenshotId: null }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(fixture.support.copy).not.toHaveBeenCalled()
  })

  it('shows and exports logs without the key, the home folder or stack traces', async () => {
    const fixture = createFixture()
    const logs = await fixture.service.listLogs()
    if (!logs.ok) throw new Error('no logs')
    expect(logs.data.map(({ id }) => id)).toEqual(['2', '1'])
    expect(JSON.stringify(logs.data)).not.toMatch(/Alice|sk-test|stack/)
    const exported = await fixture.service.exportLogs({ entryIds: ['2', 'missing'] })
    expect(exported).toMatchObject({ ok: true, data: { count: 1, folderLabel: '下载' } })
    expect(JSON.stringify(exported)).not.toContain(fixture.downloads)
    const [name] = fs.readdirSync(fixture.downloads)
    const content = fs.readFileSync(path.join(fixture.downloads, name), 'utf8')
    expect(content).toContain('ERROR install/x 失败 ~')
    expect(content).not.toMatch(/Alice|sk-test|第 1 条/)
  })

  it('shows the local route alone before sign-in and keeps a previous download error useful', async () => {
    const routes = createRelayEndpointRoutingSnapshot()
    const detail = { preferences: routes.preferences, lines: routes.lines() }
    const entries = [
      logEntry('1', { source: 'config', event: 'relay.route.active', message: '本次运行用的连接线路', detail }),
      logEntry('2', { detail: { reason: 'getaddrinfo ENOTFOUND DOCS-SUB.solov.cc' } }),
    ]
    const fixture = createFixture({ readLogs: async () => entries }, null)
    const logs = await fixture.service.listLogs()
    if (!logs.ok) throw new Error('missing logs')
    expect(logs.data.find((row) => row.id === '1')?.detail).toBe(
      'preferences: {"solov":"auto"}\nlines: ' + JSON.stringify({ solov: detail.lines.solov }),
    )
    expect(logs.data.find((row) => row.id === '2')?.detail).toContain('ENOTFOUND')
    expect(JSON.stringify(logs.data)).not.toMatch(/solov-api|docs-sub/i)
    expect(detail.preferences['solov-api']).toBe('auto')
  })

  it.each([
    ['xm', '历史账号 历史站 老站 https://API-DIRECT.solov.cc/v1 solov-api https://docs-sub.solov.cc/guide/manager#offline-packages',
      '星芒账号 https://docs-new.solov.cc', /历史账号|历史站|老站|api(?:-direct)?\.solov\.cc|solov-api|docs-sub|offline-packages/i],
    ['api', '星芒账号 https://xm-direct.solov.cc/v1 solov https://docs-new.solov.cc/guide/manager#download-installers',
      '历史账号 https://docs-sub.solov.cc', /星芒账号|xm-direct|docs-new|download-installers|\bsolov\b(?!\.)/i],
  ] as const)('uses the %s package identity for old logs and support reports before sign-in', async (packageSite, other, own, forbidden) => {
    const entry = logEntry('4', { source: 'network', message: '连接失败 ' + other + ' ' + own, detail: { endpoint: other } })
    const fixture = createFixture({ packageSite, readLogs: async () => [entry], buildFeedbackReport: async () => entry.message }, null)
    const logs = await fixture.service.listLogs()
    const info = await fixture.service.createSupportReport()
    if (!logs.ok || !info.ok) throw new Error('missing logs or report')
    expect(await fixture.service.copyLog({ entryId: entry.id })).toMatchObject({ ok: true })
    expect(await fixture.service.exportLogs({ entryIds: [entry.id] })).toMatchObject({ ok: true })
    const [name] = fs.readdirSync(fixture.downloads)
    const exported = fs.readFileSync(path.join(fixture.downloads, name), 'utf8')
    expect(vi.mocked(fixture.support.copy).mock.calls[0][0]).toBe(exported.trim())
    for (const shown of [JSON.stringify(logs.data), info.data.report, exported]) {
      expect(shown).not.toMatch(forbidden)
      expect(shown).toContain(own)
      expect(shown).toContain('连接失败')
    }
    expect(entry.message).toContain(other)
  })

  it('exports, copies and reports chat logs without what the customer wrote, while the page still shows it', async () => {
    const fixture = createFixture({ readLogs: async () => [chatEntry] })
    expect(JSON.stringify(await fixture.service.listLogs())).toContain('客户写的原话')
    await fixture.service.exportLogs({ entryIds: ['9'] })
    const [name] = fs.readdirSync(fixture.downloads)
    const exported = fs.readFileSync(path.join(fixture.downloads, name), 'utf8')
    expect(exported).toContain('chat/chat.failed [略去 6 字] {"status":500}')
    await fixture.service.copyLog({ entryId: '9' })
    expect(vi.mocked(fixture.support.copy).mock.calls[0][0]).toBe(exported.trim())
    expect(await fixture.service.copyLog({ entryId: 'gone' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    const info = await fixture.service.createSupportReport()
    expect(JSON.stringify(info)).toContain('略去 6 字')
    expect(JSON.stringify(info) + exported).not.toContain('客户写的原话')
  })

  it.each([
    ['xm', null, supportServiceUrl], ['api', null, sub2ApiSupportServiceUrl], ['xm', 'xm', supportServiceUrl], ['api', 'api', sub2ApiSupportServiceUrl],
  ] as const)('opens the support of its own site: package %s, signed in to %s', async (packageSite, siteId, url) => {
    const fixture = createFixture({ packageSite }, siteId && { siteId, userId: 7, sessionRevision: 1 })
    await fixture.service.openLink({ link: 'support' })
    expect(fixture.support.openExternal).toHaveBeenCalledWith(url)
  })

  it('keeps nothing the previous customer started once someone else is signed in', async () => {
    const changePerson = () => fixture.runtime.accountChanged?.({ lease: null, previous: null, userChanged: true })
    let release: Array<() => void> = []
    const hold = <T,>(value: T) => new Promise<T>((resolve) => { release.push(() => resolve(value)) })
    const fixture = createFixture({
      fix: () => hold({ fixed: 1, machineRemaining: false }), buildFeedbackReport: () => hold('报告'), captureWindow: () => hold(Buffer.from('png')),
    })
    await fixture.check()
    await fixture.service.fixIssue({ issueId: 'codex-dotenv' })
    const pending = [fixture.service.createSupportReport(), fixture.service.captureWindow()]
    changePerson()
    expect(fixture.support.forgetReport).toHaveBeenCalledOnce()
    for (const finish of release) finish()
    release = []
    for (const result of await Promise.all(pending)) expect(result).toMatchObject({ ok: false })
    expect(await fixture.settled()).toMatchObject({ ok: false, customerMessage: '登录状态已变化，请重新检测确认' })
    expect(fixture.support.runCheck).toHaveBeenCalledOnce()
    expect(await fixture.state()).toMatchObject({ run: { status: 'idle' }, issues: [], fixed: [], healthy: [] })
  })

  it('distinguishes a failed download write from building the bundle without exposing a local path', async () => {
    const fixture = createFixture({ downloadsDirectory: () => { throw new Error('/Users/FakePerson/Downloads') } }, null, 'darwin')
    const result = await fixture.service.exportBundle()
    expect(result).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED', customerMessage: expect.stringContaining('下载') } })
    expect(JSON.stringify(result)).not.toContain('FakePerson')
    expect(fixture.support.revealFile).not.toHaveBeenCalled()
  })

  it('exports the bundle and opens only files it exported itself', async () => {
    const fixture = createFixture()
    const result = await fixture.service.exportBundle()
    if (!result.ok) throw new Error('no bundle')
    const [name] = fs.readdirSync(fixture.downloads)
    expect(name).toMatch(/^xingmang-diagnostics-\d{8}-\d{6}Z\.zip$/)
    await fixture.service.revealExport({ exportId: result.data.exportId })
    expect(fixture.support.revealFile).toHaveBeenCalledWith(path.join(fixture.downloads, name))
    expect(await fixture.service.revealExport({ exportId: 'C:\\Windows\\system32' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  })

  it('copies exactly the report that was previewed, with secrets removed from the typed text', async () => {
    const fixture = createFixture()
    const info = await fixture.service.createSupportReport()
    const shot = await fixture.service.captureWindow()
    if (!info.ok || !shot.ok) throw new Error('no report')
    expect(info.data.report).not.toMatch(/Alice|sk-test/)
    expect(await fixture.service.copySupportMessage({ topic: 'billing', text: `没到账 ${relayKey}`, reportId: info.data.reportId, screenshotId: shot.data.screenshotId }))
      .toEqual({ ok: true, data: { screenshotIncluded: true } })
    const [text] = vi.mocked(fixture.support.copy).mock.calls[0]
    expect(text).toContain(info.data.report)
    expect(text).toContain('没到账')
    expect(text).not.toContain(relayKey)
  })

  it('copies the words and the fresh report after re-login even if the screenshot is gone', async () => {
    const { service, support, runtime, account } = createFixture()
    const shot = await service.captureWindow()
    const previous = account.lease
    if (!shot.ok || !previous) throw new Error('missing setup')
    account.lease = null
    runtime.accountChanged?.({ previous, lease: null, userChanged: true })
    account.lease = { ...previous, sessionRevision: 3 }
    runtime.accountChanged?.({ previous: null, lease: account.lease, userChanged: true })
    const report = await service.createSupportReport()
    if (!report.ok) throw new Error('no report')
    const result = await service.copySupportMessage({ topic: 'problem', text: '保留这句', reportId: report.data.reportId, screenshotId: shot.data.screenshotId })
    expect(result).toEqual({ ok: true, data: { screenshotIncluded: false, screenshotMissing: true } })
    expect(support.copy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('保留这句'), undefined)
    expect(vi.mocked(support.copy).mock.calls[0][0]).toContain(report.data.report)
    expect(report.data).toMatchObject({ screenshotAvailable: false })
  })

  it('keeps a valid picture on renewal and never substitutes a different one for a stale handle', async () => {
    const { service, support, runtime, account } = createFixture()
    const shot = await service.captureWindow()
    if (!shot.ok) throw new Error('no screenshot')
    runtime.accountChanged?.({ previous: account.lease, lease: account.lease, userChanged: false })
    const message = { topic: 'problem', text: '问题', reportId: null, screenshotId: shot.data.screenshotId } as const
    expect(await service.createSupportReport()).toMatchObject({ ok: true, data: { screenshotAvailable: true } })
    expect(await service.copySupportMessage(message)).toEqual({ ok: true, data: { screenshotIncluded: true } })
    await service.captureWindow()
    expect(await service.copySupportMessage(message)).toMatchObject({ ok: true, data: { screenshotMissing: true } })
    expect(support.copy).toHaveBeenLastCalledWith(expect.stringContaining('问题'), undefined)
    expect(await service.copySupportMessage({ ...message, reportId: 'old' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(support.copy).toHaveBeenCalledTimes(2)
  })

  it('keeps the report the customer sees when an earlier request finishes later', async () => {
    const finish: Array<(text: string) => void> = []
    const fixture = createFixture({ buildFeedbackReport: () => new Promise((resolve) => { finish.push(resolve) }) })
    const earlier = fixture.service.createSupportReport()
    const later = fixture.service.createSupportReport()
    await vi.waitFor(() => expect(finish).toHaveLength(2))
    finish[1]('后要的')
    const shown = await later
    finish[0]('先要的')
    await earlier
    if (!shown.ok) throw new Error('no report')
    expect(await fixture.service.copySupportMessage({ topic: 'problem', text: 'x', reportId: shown.data.reportId, screenshotId: null })).toMatchObject({ ok: true })
    expect(vi.mocked(fixture.support.copy).mock.calls[0][0]).toContain('后要的')
  })

  it('previews and copies only the normalized pasted picture until the account changes', async () => {
    const { service, support, runtime, account } = createFixture()
    const shown = await service.attachSupportScreenshot({ bytes: new Uint8Array(screenshotPng) })
    if (!shown.ok) throw new Error('no screenshot')
    const png = Buffer.from('normalized')
    expect(shown.data.dataUrl).toBe('data:image/png;base64,' + png.toString('base64'))
    expect(support.copy).not.toHaveBeenCalled()
    const message = { topic: 'problem', text: '出错了', reportId: null, screenshotId: shown.data.screenshotId } as const
    expect(await service.copySupportMessage(message)).toMatchObject({ ok: true, data: { screenshotIncluded: true } })
    expect(support.copy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('出错了'), png)
    runtime.accountChanged?.({ previous: account.lease, lease: null, userChanged: true })
    expect(await service.copySupportMessage(message)).toMatchObject({ ok: true, data: { screenshotMissing: true } })
    expect(support.copy).toHaveBeenLastCalledWith(expect.any(String), undefined)
  })

  it.each(['paste', 'capture'])('releases a removed %s without dropping the text or the report', async (source) => {
    const { service, support } = createFixture()
    const image = source === 'paste' ? await service.attachSupportScreenshot({ bytes: screenshotPng }) : await service.captureWindow()
    const info = await service.createSupportReport()
    if (!image.ok || !info.ok) throw new Error('missing setup')
    const { screenshotId } = image.data
    expect(info.data.screenshotAvailable).toBe(true)
    expect(await service.releaseSupportScreenshot({ screenshotId })).toEqual({ ok: true, data: { released: true } })
    expect(await service.copySupportMessage({ topic: 'problem', text: '保留文字', reportId: info.data.reportId, screenshotId }))
      .toEqual({ ok: true, data: { screenshotIncluded: false, screenshotMissing: true } })
    expect(support.copy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(info.data.report), undefined)
    expect(await service.createSupportReport()).toMatchObject({ ok: true, data: { screenshotAvailable: false } })
  })

  it('ignores a repeated release of an older screenshot after attaching another one while signed out', async () => {
    const { service, support } = createFixture({}, null)
    const before = await service.captureWindow()
    if (!before.ok) throw new Error('no capture')
    const old = { screenshotId: before.data.screenshotId }
    await service.releaseSupportScreenshot(old)
    const after = await service.attachSupportScreenshot({ bytes: screenshotPng })
    if (!after.ok) throw new Error('no paste')
    expect(await service.releaseSupportScreenshot(old)).toEqual({ ok: true, data: { released: false } })
    expect(await service.copySupportMessage({ topic: 'problem', text: '新图', reportId: null, screenshotId: after.data.screenshotId }))
      .toEqual({ ok: true, data: { screenshotIncluded: true } })
    expect(support.copy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('新图'), Buffer.from('normalized'))
  })

  it('refuses invalid or oversized pasted pictures without replacing a good capture', async () => {
    const { service, support } = createFixture()
    const shot = await service.captureWindow()
    if (!shot.ok) throw new Error('no screenshot')
    const huge = Buffer.from(screenshotPng)
    huge.writeUInt32BE(12000, 16)
    huge.writeUInt32BE(12000, 20)
    for (const bytes of [Buffer.from('text'), huge]) {
      expect(await service.attachSupportScreenshot({ bytes })).toMatchObject({ ok: false })
    }
    expect(decode).not.toHaveBeenCalled()
    decode.mockReturnValueOnce({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) })
    expect(await service.attachSupportScreenshot({ bytes: screenshotPng })).toMatchObject({ ok: false })
    decode.mockReturnValueOnce({ isEmpty: () => false, toPNG: () => Buffer.alloc(20 * 1024 * 1024 + 1) })
    expect(await service.attachSupportScreenshot({ bytes: screenshotPng })).toMatchObject({ ok: false })
    expect(await service.copySupportMessage({ topic: 'problem', text: 'x', reportId: null, screenshotId: shot.data.screenshotId })).toMatchObject({ ok: true, data: { screenshotIncluded: true } })
    expect(support.copy).toHaveBeenCalledExactlyOnceWith(expect.any(String), Buffer.from('png'))
  })

  it('does not let an earlier window capture overwrite a pasted screenshot', async () => {
    let finish!: (value: Buffer) => void
    const { service, support } = createFixture({ captureWindow: () => new Promise((resolve) => { finish = resolve }) })
    const pending = service.captureWindow()
    const shown = await service.attachSupportScreenshot({ bytes: screenshotPng })
    finish(Buffer.from('earlier'))
    await pending
    if (!shown.ok) throw new Error('no screenshot')
    await service.copySupportMessage({ topic: 'problem', text: 'x', reportId: null, screenshotId: shown.data.screenshotId })
    expect(support.copy).toHaveBeenCalledExactlyOnceWith(expect.any(String), Buffer.from('normalized'))
  })

  it('keeps the screenshot the customer sees when an earlier capture finishes later', async () => {
    const finish: Array<(png: Buffer) => void> = []
    const fixture = createFixture({ captureWindow: () => new Promise((resolve) => { finish.push(resolve) }) })
    const earlier = fixture.service.captureWindow()
    const later = fixture.service.captureWindow()
    finish[1](Buffer.from('later'))
    const shown = await later
    finish[0](Buffer.from('earlier'))
    await earlier
    if (!shown.ok) throw new Error('no screenshot')
    expect(await fixture.service.copySupportMessage({ topic: 'problem', text: 'x', reportId: null, screenshotId: shown.data.screenshotId })).toMatchObject({ ok: true })
    expect(fixture.support.copy).toHaveBeenCalledWith(expect.any(String), Buffer.from('later'))
  })

  it('does not call the service healthy when its status could not be read', async () => {
    expect(await createFixture({ readServiceStatus: async () => null }).service.getServiceStatus()).toMatchObject({ ok: false })
    expect(await createFixture({ readServiceStatus: async () => ({ maintenance: { message: null } }) }).service.getServiceStatus())
      .toMatchObject({ ok: true, data: { maintenance: true } })
    expect(await createFixture().service.getServiceStatus()).toMatchObject({ ok: true, data: { maintenance: false } })
  })

  it('leaves no listener and sends nothing after dispose', async () => {
    const fixture = createFixture()
    fixture.runtime.dispose?.()
    await fixture.service.startCheck()
    expect(fixture.events).toEqual([])
  })
})

describe('local support drafts', () => {
  const draft = { topic: 'billing', text: '  订单\n还没写完  ', includeReport: false } as const

  it('restores the exact draft for the same owner after restarting without a screenshot or a report', async () => {
    const first = createFixture()
    await first.service.captureWindow()
    await first.service.createSupportReport()
    expect(await first.service.saveSupportDraft(draft)).toMatchObject({ ok: true })
    first.runtime.dispose?.()
    const other = createFixture({}, { siteId: 'api', userId: 7, sessionRevision: 2 }, 'win32', { directory: first.downloads })
    expect(await other.service.getSupportDraft()).toEqual({ ok: true, data: null })
    other.account.lease = { siteId: 'xm', userId: 8, sessionRevision: 3 }
    expect(await other.service.getSupportDraft()).toEqual({ ok: true, data: null })
    other.account.lease = { siteId: 'xm', userId: 7, sessionRevision: 4 }
    expect(await other.service.getSupportDraft()).toEqual({ ok: true, data: draft })
    expect(first.support.copy).not.toHaveBeenCalled()
    expect(first.support.openExternal).not.toHaveBeenCalled()
  })

  it('orders rapid edits, flushes on quit and never brings back a cleared draft', async () => {
    const { service, runtime, downloads } = createFixture()
    const writes = ['一', '二', '三'].map((text) => service.saveSupportDraft({ ...draft, text }))
    await runtime.prepareToQuit?.()
    const restarted = createFixture({}, undefined, 'win32', { directory: downloads })
    expect(await restarted.service.getSupportDraft()).toEqual({ ok: true, data: { ...draft, text: '三' } })
    await Promise.all(writes)
    await Promise.all([service.saveSupportDraft(draft), service.saveSupportDraft({ ...draft, text: '' })])
    expect(await restarted.service.getSupportDraft()).toEqual({ ok: true, data: null })
  })

  it('never uses a shared file while signed out or writes plaintext when protection is unavailable', async () => {
    const { service, account, downloads } = createFixture({}, null)
    expect((await service.getSupportDraft()).ok).toBe(false)
    expect((await service.saveSupportDraft(draft)).ok).toBe(false)
    account.lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    protection.available = false
    expect((await service.saveSupportDraft(draft)).ok).toBe(false)
    expect(fs.readdirSync(downloads)).toEqual([])
  })

  it('coalesces edits queued behind a slow write and flushes the last one', async () => {
    const { service, runtime, downloads } = createFixture()
    const write = localData.writeAtomicSafeUtf8File
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let start!: () => void
    const started = new Promise<void>((resolve) => { start = resolve })
    const calls = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementationOnce(async (...args) => {
      await write(...args)
      start()
      await held
    })
    const first = service.saveSupportDraft(draft)
    await started
    const edits = Array.from({ length: 20 }, (_, index) => service.saveSupportDraft({ ...draft, text: `新草稿${index}` }))
    const flushed = runtime.prepareToQuit?.()
    release()
    await flushed
    await Promise.all([first, ...edits])
    expect(await createFixture({}, undefined, 'win32', { directory: downloads }).service.getSupportDraft())
      .toEqual({ ok: true, data: { ...draft, text: '新草稿19' } })
    expect(calls).toHaveBeenCalledTimes(2)
  })

  it('rejects stale writes and unreadable, foreign or newer files without overwriting them', async () => {
    const { service, account, downloads } = createFixture()
    const writing = service.saveSupportDraft(draft)
    account.lease = { siteId: 'api', userId: 7, sessionRevision: 2 }
    expect((await writing).ok).toBe(false)
    expect(fs.readdirSync(downloads)).toEqual([])
    expect((await service.saveSupportDraft(draft)).ok).toBe(true)
    const file = path.join(downloads, 'support-drafts', 'api-7.dat')
    const content = fs.readFileSync(file, 'utf8')
    expect(content).not.toContain('还没写完')
    const original = { version: 1, siteId: 'api', userId: 7, draft }
    expect(JSON.parse(protection.encrypt.mock.calls[0][0])).toEqual(original)
    for (const record of [null, { ...original, version: 2 }, { ...original, siteId: 'xm' }, { ...original, userId: 8 }]) {
      const unreadable = record ? protection.encrypt(JSON.stringify(record)).toString('base64') : 'unreadable'
      fs.writeFileSync(file, unreadable)
      expect((await service.getSupportDraft()).ok).toBe(false)
      expect((await service.saveSupportDraft(draft)).ok).toBe(false)
      expect((await service.saveSupportDraft({ ...draft, text: '' })).ok).toBe(false)
      expect(fs.readFileSync(file, 'utf8')).toBe(unreadable)
    }
  })

  it('binds both methods to the displayed session and accepts no attachments, reports or owner in the draft', () => {
    const { getSupportDraft, saveSupportDraft } = diagnosticsDomain.methods
    for (const method of [getSupportDraft, saveSupportDraft]) {
      expect(method.log).toBe('secret')
      expect(method.login).toBeUndefined()
    }
    const parse = saveSupportDraft.input as (value: unknown) => unknown
    for (const change of [{ screenshot: 'pic' }, { report: 'summary' }, { userId: 1 }, { text: 'a'.repeat(20_001) }, { text: '\0' }, { topic: 'other' }]) {
      expect(() => parse({ ...draft, ...change })).toThrow()
    }
    fc.assert(fc.property(fc.string({ unit: 'binary' }), fc.boolean(), fc.string(), (text, includeReport, field) => {
      const input = { ...draft, text, includeReport }
      if (text.includes('\0')) expect(() => parse(input)).toThrow()
      else expect(parse(input)).toEqual(input)
      if (!Object.hasOwn(input, field)) expect(() => parse({ ...input, [field]: text })).toThrow()
    }))
  })
})

describe('diagnostic and support output privacy', () => {
  it('keeps usable records in a mixed log on screen and in all exports', async () => {
    const messages = ['之前正常', '{"tokens":1200}', '{"tokens":{"input":1200}}', '中间正常',
      '{\\"password\\":\\"fixtureMarker', '-----BEGIN PRIVATE KEY----- fixtureMarker -----END PRIVATE KEY-----', '最后正常']
    const entries = messages.map((message, index) => logEntry(String(index), { message }))
    const fixture = createFixture({ readLogs: async () => entries })
    const listed = await fixture.service.listLogs()
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error('no logs')
    expect(listed.data).toHaveLength(messages.length)
    const exported = await fixture.service.exportLogs({ entryIds: entries.map(({ id }) => id) })
    expect(exported).toMatchObject({ ok: true, data: { count: messages.length } })
    const file = fs.readFileSync(path.join(fixture.downloads, fs.readdirSync(fixture.downloads)[0]), 'utf8')
    for (const output of [listed.data.map(({ message }) => message).join('\n'), file]) {
      for (const message of messages.slice(0, 4).concat('最后正常')) expect(output).toContain(message)
      expect(output).not.toContain('fixtureMarker')
    }
    expect(await fixture.service.exportBundle()).toMatchObject({ ok: true })
    expect(entries.map(({ message }) => message)).toEqual(messages)
  })

  it('isolates an unverifiable body without changing the other rows with random inputs', async () => {
    let message = ''
    const fixture = createFixture({ readLogs: async () => [logEntry('1'), logEntry('2', { message }), logEntry('3'), logEntry('4')] })
    const create = bundleRedaction.createBundleRedactor
    vi.spyOn(bundleRedaction, 'createBundleRedactor').mockImplementation((context) => {
      const original = create(context)
      return { ...original, isClean: (value, fields) => !value.includes('未能核对') && original.isClean(value, fields) }
    })
    await fc.assert(fc.asyncProperty(fc.string(), async (text) => {
      message = '未能核对' + text
      const result = await fixture.service.listLogs()
      if (!result.ok) throw new Error('missing rows')
      expect(result.data.map((row) => row.message)).toEqual(['第 4 条', '第 3 条', '已隐去', '第 1 条'])
      expect(await fixture.service.copyLog({ entryId: '2' })).toMatchObject({ ok: true })
      expect(vi.mocked(fixture.support.copy).mock.calls.at(-1)?.[0]).toMatch(/install\/x 已隐去$/)
    }), { numRuns: 25 })
  })

  it.each([
    '忘记密码 abc@qq.com',
    '忘记密码，邮箱 abc@qq.com',
    '重置密码，账号：abc@qq.com',
    '我的账号 abc@qq.com 忘记密码',
    '修改密码 abc@qq.com',
    '忘记登录密码 abc@qq.com',
    '忘记密码：账号 abc@qq.com',
    '重置密钥 abc@qq.com',
    '忘记密码！abc@qq.com',
    '忘记密码~ abc@qq.com',
    '忘记密码~',
  ])('copies a short password request in support messages: %s', async (text) => {
    const fixture = createFixture()
    const preview = await fixture.service.createSupportReport()
    if (!preview.ok) throw new Error('missing preview')
    for (const reportId of [null, preview.data.reportId]) {
      const result = await fixture.service.copySupportMessage({ topic: 'problem', text, reportId, screenshotId: null })
      expect(result).toMatchObject({ ok: true })
      const copied = vi.mocked(fixture.support.copy).mock.calls.at(-1)?.[0]
      expect(copied?.split('\n')[1]).toBe(text.replace('abc@qq.com', 'a***@qq.com'))
      expect(copied).not.toContain('abc@qq.com')
    }
  })

  it('asks for a new support message if only a label survives privacy filtering', async () => {
    const fixture = createFixture()
    const preview = await fixture.service.createSupportReport()
    if (!preview.ok) throw new Error('missing preview')
    for (const reportId of [preview.data.reportId, null]) {
      const result = await fixture.service.copySupportMessage({ topic: 'problem', text: '关于验证码：示例内容', reportId, screenshotId: null })
      expect(result).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('重新描述') } })
    }
    expect(fixture.support.copy).not.toHaveBeenCalled()
  })

  it.each(['xm', 'api'] as const)('requires a problem before copying support text or attachments on %s', async (siteId) => {
    const fixture = createFixture({ packageSite: siteId }, { siteId, userId: 7, sessionRevision: 1 })
    const preview = await fixture.service.createSupportReport()
    const shot = await fixture.service.captureWindow()
    if (!preview.ok || !shot.ok) throw new Error('missing preview')
    for (const reportId of [preview.data.reportId, null]) {
      const copy = (text: string) => fixture.service.copySupportMessage({ topic: 'problem', text, reportId, screenshotId: shot.data.screenshotId })
      const write = vi.mocked(fixture.support.copy)
      write.mockClear()
      for (const text of ['登录验证码：示例内容', '关于短信验证码：示例内容', '授权码：示例内容', 'token=fixtureMarker', '问题描述：192.168.1.2',
        'C:\\Users\\Alice', '问题描述：C:\\Users\\Alice', '邮箱地址：abc@qq.com', '邮箱验证码：示例内容']) {
        expect(await copy(text)).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED', customerMessage: expect.stringContaining('重新描述') } })
      }
      expect(write).not.toHaveBeenCalled()
      expect(await copy('登录失败，验证码：示例内容')).toMatchObject({ ok: true, data: { screenshotIncluded: true } })
      expect(write.mock.calls[0][0]).toBe('遇到问题\n登录失败，验证码：[REDACTED]' + (reportId ? '\n\n' + preview.data.report : ''))
    }
  })

  it('does not let an attached report stand in for a problem lost while filtering the subject and body together', async () => {
    const fixture = createFixture({ buildFeedbackReport: async () => '报告\n打不开' })
    const preview = await fixture.service.createSupportReport()
    if (!preview.ok) throw new Error('missing preview')
    const create = bundleRedaction.createBundleRedactor
    vi.spyOn(bundleRedaction, 'createBundleRedactor').mockImplementation((context) => {
      const original = create(context)
      return { ...original, text: (value, limit) => original.text(value, limit).replace('遇到问题\n打不开', '遇到问题\n[REDACTED]') }
    })
    for (const reportId of [preview.data.reportId, null]) {
      const result = await fixture.service.copySupportMessage({ topic: 'problem', text: '打不开', reportId, screenshotId: null })
      expect(result).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED', customerMessage: expect.stringContaining('重新描述') } })
    }
    expect(fixture.support.copy).not.toHaveBeenCalled()
  })

  it.each(['install', 'main', 'window'])('preserves a permitted %s log body on every exit even for a matching identity', async (source) => {
    const entry = logEntry('1', { source, message: '空间不足 ' + source + ' ' + relayKey })
    const fixture = createFixture({ identityNames: [source], readLogs: async () => [entry, chatEntry] })
    expect(await fixture.service.listLogs()).toMatchObject({ ok: true, data: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('空间不足 [USER]') })]) })
    expect(await fixture.service.copyLog({ entryId: entry.id })).toMatchObject({ ok: true })
    expect(await fixture.service.exportLogs({ entryIds: [entry.id, chatEntry.id] })).toMatchObject({ ok: true })
    const file = fs.readFileSync(path.join(fixture.downloads, fs.readdirSync(fixture.downloads)[0]), 'utf8')
    for (const text of [file, vi.mocked(fixture.support.copy).mock.calls[0][0]]) {
      expect(text).toContain('空间不足 [USER]')
      expect(text).not.toContain(relayKey)
      expect(text).not.toContain(chatEntry.message)
    }
    expect(await fixture.service.exportBundle()).toMatchObject({ ok: true })
  })

  it('refuses a support message reduced to a field label and a mask', async () => {
    const fixture = createFixture()
    const result = await fixture.service.copySupportMessage({ topic: 'problem', text: '验证码：示例内容', reportId: null, screenshotId: null })
    expect(result).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED' } })
    expect(fixture.support.copy).not.toHaveBeenCalled()
  })

  it('distinguishes generated log fields from the same words in user content on every exit', async () => {
    const at = '2026-12-28T01:02:03.456Z'
    const id = at + ':3456:12'
    const entry = logEntry(id, { timestamp: at, level: 'error', message: '操作失败 error' })
    const fixture = createFixture({ identityNames: ['error', 'level', 'message', 'sourceId'], readLogs: async () => [entry] })
    expect(await fixture.service.listLogs()).toMatchObject({ ok: true, data: [{ id, at, level: 'error', message: '操作失败 [USER]' }] })
    expect(await fixture.service.copyLog({ entryId: id })).toMatchObject({ ok: true })
    expect(fixture.support.copy).toHaveBeenCalledWith(expect.stringContaining('ERROR install/x 操作失败 [USER]'))
    expect(await fixture.service.exportLogs({ entryIds: [id] })).toMatchObject({ ok: true })
    expect(fs.readFileSync(path.join(fixture.downloads, fs.readdirSync(fixture.downloads)[0]), 'utf8')).toContain('ERROR install/x 操作失败 [USER]')
    expect(entry.message).toBe('操作失败 error')
  })

  it('keeps status counters and omitted lengths when machine names match their values', async () => {
    const entry = logEntry('1', { message: '电脑 500', detail: { status: 500, nested: { pending: false, owner: '500' } } })
    const omitted = { ...chatEntry, message: '文'.repeat(500), detail: null }
    const fixture = createFixture({ identityNames: ['500', 'false'], readLogs: async () => [entry, omitted] })
    expect(await fixture.service.listLogs()).toMatchObject({
      ok: true, data: expect.arrayContaining([expect.objectContaining({
        message: '电脑 [USER]', detail: 'status: 500\nnested: {"pending":false,"owner":"[USER]"}',
      })]),
    })
    expect(await fixture.service.copyLog({ entryId: omitted.id })).toMatchObject({ ok: true })
    expect(fixture.support.copy).toHaveBeenCalledWith(expect.stringContaining('[略去 500 字]'))
    expect(await fixture.service.exportLogs({ entryIds: [entry.id, omitted.id] })).toMatchObject({ ok: true })
    const output = fs.readFileSync(path.join(fixture.downloads, fs.readdirSync(fixture.downloads)[0]), 'utf8')
    expect(output).toContain('[略去 500 字]')
    expect(output).not.toContain(omitted.message)
    expect(await fixture.service.exportBundle()).toMatchObject({ ok: true })
  })

  it('tells the customer when a required part could not be collected instead of saving silently', async () => {
    const fixture = createFixture({ latestReport: () => { throw new Error('fixture') } })
    expect(await fixture.service.exportBundle()).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED', customerMessage: expect.stringMatching(/未能|未保存/) } })
    expect(fs.readdirSync(fixture.downloads)).toHaveLength(0)
    const noSystem = createFixture({ systemName: async () => { throw new Error('fixture') } })
    expect(await noSystem.service.exportBundle()).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED', customerMessage: expect.stringContaining('未保存') } })
    expect(fs.readdirSync(noSystem.downloads)).toHaveLength(0)
  })

  it('keeps a Chinese problem description on the clipboard with and without the report', async () => {
    const fixture = createFixture()
    const preview = await fixture.service.createSupportReport()
    if (!preview.ok) throw new Error('missing preview')
    for (const reportId of [preview.data.reportId, null]) {
      for (const text of ['关于验证码：点了发送以后界面一直卡住。', '重置密码：收不到验证码', '验证码：点击发送后一直没有反应', 'API Key：点了复制没有反应', '群聊里输入@助手。没有反应',
        'API Key: 无法新建', 'API Key：无法新建', '验证码：提示已过期', '密钥：额度用完了',
        '验证码：点击发送后没有反应。等了几分钟还是没收到。', '重置密码：一直收不到验证码。请帮忙看看。', 'API Key：点了复制按钮没反应，重试也一样。']) {
        const result = await fixture.service.copySupportMessage({ topic: 'problem', text, reportId, screenshotId: null })
        expect(result.ok).toBe(true)
        expect(vi.mocked(fixture.support.copy).mock.calls.at(-1)?.[0]).toContain(text)
      }
    }
  })

  it('uses the same in-memory snapshot when formatting and checking one report', async () => {
    const known = ['syntheticValue']
    const redactionSecrets = vi.fn(() => known)
    const buildFeedbackReport = vi.fn(async () => '正常 syntheticValue')
    const fixture = createFixture({ buildFeedbackReport, redactionSecrets })
    const report = await fixture.service.createSupportReport()
    expect(report).toMatchObject({ ok: true, data: { report: '正常 [REDACTED]' } })
    expect(buildFeedbackReport).toHaveBeenCalledExactlyOnceWith(expect.any(Function), known)
    expect(redactionSecrets).toHaveBeenCalledOnce()
  })

  afterEach(() => { vi.restoreAllMocks() })

  function refuseOutput() {
    const create = bundleRedaction.createBundleRedactor
    const isClean = vi.fn((_value: string) => false)
    vi.spyOn(bundleRedaction, 'createBundleRedactor').mockImplementationOnce((context) => ({ ...create(context), isClean }))
    return isClean
  }

  it.each([
    ['listLogs', (service: DiagnosticsDomainService) => service.listLogs(), 'READ_FAILED', /第 1 条/],
    ['exportLogs', (service: DiagnosticsDomainService) => service.exportLogs({ entryIds: ['1'] }), 'WRITE_FAILED', /第 1 条\n$/],
    ['copyLog', (service: DiagnosticsDomainService) => service.copyLog({ entryId: '1' }), 'WRITE_FAILED', /第 1 条$/],
    ['createSupportReport', (service: DiagnosticsDomainService) => service.createSupportReport(), 'READ_FAILED', /报告.*\n.*略去 6 字/],
    ['copyText', (service: DiagnosticsDomainService) => service.copyText({ text: '账号编号 7' }), 'WRITE_FAILED', /^账号编号 7$/],
  ] as const)('withholds the finished output of %s if the final check fails', async (_action, invoke, code, expected) => {
    const fixture = createFixture()
    const isClean = refuseOutput()
    const result = await invoke(fixture.service)
    if (_action === 'listLogs' || _action === 'exportLogs' || _action === 'copyLog') {
      expect(isClean).toHaveBeenLastCalledWith(expect.stringMatching(expected), expect.arrayContaining([expect.stringContaining('第 1 条')]))
    } else {
      expect(isClean).toHaveBeenLastCalledWith(expect.stringMatching(expected))
    }
    expect(result).toMatchObject({ ok: false, error: { code } })
    expect(JSON.stringify(result)).not.toMatch(/第 1 条|略去 6 字|Alice|账号编号 7/)
    expect(fixture.support.copy).not.toHaveBeenCalled()
    expect(fs.readdirSync(fixture.downloads)).toEqual([])
  })

  it('checks the exact message including the preview before copying any text or picture', async () => {
    const fixture = createFixture()
    const info = await fixture.service.createSupportReport()
    const shot = await fixture.service.captureWindow()
    if (!info.ok || !shot.ok) throw new Error('missing preview')
    const isClean = refuseOutput()
    const result = await fixture.service.copySupportMessage({
      topic: 'problem', text: '  打不开  ', reportId: info.data.reportId, screenshotId: shot.data.screenshotId,
    })
    expect(isClean).toHaveBeenLastCalledWith(`遇到问题\n打不开\n\n${info.data.report}`)
    expect(result).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED' } })
    expect(fixture.support.copy).not.toHaveBeenCalled()
  })

  it('rejects a report if a value in the preview has become sensitive since it was shown', async () => {
    const secrets: string[] = []
    const fixture = createFixture({ redactionSecrets: () => secrets, buildFeedbackReport: async () => '报告 containsFixtureMarker' })
    const info = await fixture.service.createSupportReport()
    if (!info.ok) throw new Error('missing preview')
    expect(info.data.report).toContain('containsFixtureMarker')
    secrets.push('containsFixtureMarker')
    const result = await fixture.service.copySupportMessage({ topic: 'problem', text: '打不开', reportId: info.data.reportId, screenshotId: null })
    expect(result).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED' } })
    expect(fixture.support.copy).not.toHaveBeenCalled()
  })

  it('preserves ordinary account lines and checks any private text supplied to the same method', async () => {
    const fixture = createFixture({ redactionSecrets: () => ['fixtureMarker'] })
    const normal = '星芒 AI 1.0.0，Windows 11\n账号编号 7'
    expect(await fixture.service.copyText({ text: normal })).toEqual({ ok: true, data: { copied: true } })
    expect(fixture.support.copy).toHaveBeenCalledWith(normal)
    expect(await fixture.service.copyText({ text: `${normal}\nC:\\Users\\Alice\\work.txt fixtureMarker` })).toMatchObject({ ok: true })
    const [text] = vi.mocked(fixture.support.copy).mock.calls[1]
    expect(text).toContain(normal)
    expect(text).not.toMatch(/Alice|fixtureMarker/)
  })

  it.each([
    { id: 'customer@example.test' },
    { timestamp: 'C:\\Users\\Alice\\local.txt' },
  ])('never sends private log metadata to the renderer: %o', async (metadata) => {
    const fixture = createFixture({ readLogs: async () => [logEntry('1', metadata)] })
    expect(await fixture.service.listLogs()).toMatchObject({ ok: false, error: { code: 'READ_FAILED' } })
  })

  it('keeps normal log references, API routes and status codes even when a PID looks like a login name', async () => {
    const at = '2026-12-26T11:00:02.000Z'
    const id = `${at}:12345:9`
    const message = 'POST /v1/messages 502'
    const entry = logEntry(id, { timestamp: at, level: 'warn', source: 'network', message, detail: { status: 502, attempts: 2 } })
    const fixture = createFixture({
      userHome: 'C:\\Users\\12345', codexHome: 'C:\\Users\\12345\\.codex', identityNames: ['12345'],
      readLogs: async () => [entry],
    })
    expect(await fixture.service.listLogs()).toEqual({
      ok: true, data: [{ id, at, level: 'warning', sourceId: 'network', message, detail: 'status: 502\nattempts: 2' }],
    })
    expect(await fixture.service.copyLog({ entryId: id })).toEqual({ ok: true, data: { copied: true } })
    expect(fixture.support.copy).toHaveBeenCalledWith(`${at} WARN network/x ${message} {"status":502,"attempts":2}`)
  })

  it('redacts known values before clipping and keeps the original log intact with random inputs', async () => {
    let secret = ''
    let entry = logEntry('1')
    const fixture = createFixture({ redactionSecrets: () => [secret], readLogs: async () => [entry] })
    await fc.assert(fc.asyncProperty(fc.nat(), fc.integer({ min: 290, max: 299 }), async (number, length) => {
      secret = `fixtureMarker-${number}`
      const original = `${'测'.repeat(length)}${secret} 后续`
      entry = logEntry('1', { message: original, detail: { reason: original } })
      const logs = await fixture.service.listLogs()
      if (!logs.ok) throw new Error('missing log')
      const shown = logs.data[0]
      for (const line of [shown.message, shown.detail]) {
        expect(line).toContain('测'.repeat(length))
        expect(line).not.toContain('f')
      }
      expect(entry).toMatchObject({ message: original, detail: { reason: original } })
      const result = await fixture.service.copySupportMessage({
        topic: 'suggestion', text: `请看 ${secret} C:\\Users\\Alice\\work.txt\n保留这行`, reportId: null, screenshotId: null,
      })
      expect(result).toEqual({ ok: true, data: { screenshotIncluded: false } })
      const [message, image] = vi.mocked(fixture.support.copy).mock.calls.at(-1)!
      expect(message).toContain('功能建议\n请看')
      expect(message).toContain('保留这行')
      expect(message).not.toMatch(/Alice|fixtureMarker|work\.txt/)
      expect(image).toBeUndefined()
    }))
  })
})

describe('diagnostics input', () => {
  it('requires a bounded screenshot id for release even without a login and keeps it out of logs', () => {
    const method = diagnosticsDomain.methods.releaseSupportScreenshot
    expect(method.log).toBe('secret')
    expect(method.login).toBe('optional')
    for (const screenshotId of [null, '', ' ', 'a\nb', 'a'.repeat(129)]) {
      expect(() => method.input({ screenshotId })).toThrow()
    }
  })

  it('only accepts bounded pasted screenshot bytes and keeps them out of logs', () => {
    const method = diagnosticsDomain.methods.attachSupportScreenshot
    expect(method.log).toBe('secret')
    expect(method.login).toBe('optional')
    for (const bytes of [[], 'data:image/png;base64,AAAA', new Uint8Array(), new Uint8Array(20 * 1024 * 1024 + 1)]) {
      expect(() => method.input({ bytes })).toThrow()
    }
    expect(() => method.input({ bytes: screenshotPng, path: 'image.png' })).toThrow()
    expect(() => parseSupportDraft({ topic: 'problem', text: 'x', includeReport: false, screenshot: screenshotPng })).toThrow()
  })

  it('refuses a missing field, an extra field and a wrong type on every method', () => {
    const valid: Record<string, Record<string, unknown>> = {
      fixIssue: { issueId: 'node' },
      undoFix: { issueId: 'node' },
      installOptional: { itemId: 'git' },
      exportLogs: { entryIds: ['1'] },
      copyLog: { entryId: '1' },
      revealExport: { exportId: 'a' },
      saveSupportDraft: { topic: 'suggestion', text: 'x', includeReport: false },
      attachSupportScreenshot: { bytes: new Uint8Array(screenshotPng) },
      releaseSupportScreenshot: { screenshotId: 'shot' },
      copySupportMessage: { topic: 'problem', text: 'x', reportId: null, screenshotId: null },
      copyText: { text: 'x' },
      openLink: { link: 'support' },
    }
    const withInput = Object.entries(diagnosticsDomain.methods).filter(([, { input }]) => input !== 'none')
    expect(withInput.map(([name]) => name).sort()).toEqual(Object.keys(valid).sort())
    for (const [name, { input }] of withInput) {
      const parse = input as (value: unknown) => unknown
      expect(parse(valid[name])).toEqual(valid[name])
      expect(() => parse({ ...valid[name], extra: 1 }), name).toThrow()
      for (const key of Object.keys(valid[name])) {
        const { [key]: _removed, ...rest } = valid[name]
        expect(() => parse(rest), `${name} without ${key}`).toThrow()
        expect(() => parse({ ...valid[name], [key]: 7 }), `${name} with a number as ${key}`).toThrow()
      }
      expect(() => parse(undefined), name).toThrow()
    }
    expect(() => (diagnosticsDomain.methods.openLink.input as (value: unknown) => unknown)({ link: 'https://evil.example' })).toThrow()
  })
})

describe('diagnostics helpers', () => {
  it('never overwrites a file already in the downloads folder', () => {
    const taken = new Set([path.join('/d', 'a.zip'), path.join('/d', 'a-2.zip')])
    expect(resolveExportPath('/d', 'a.zip', (file) => taken.has(file))).toBe(path.join('/d', 'a-3.zip'))
  })

  it('treats an unknown percentage as unknown, not as zero', () => {
    expect(readInstallPercent({ message: 'x' })).toBeNull()
    expect(readInstallPercent({ percent: null })).toBeNull()
    expect(readInstallPercent({ percent: 140 })).toBe(100)
  })
})

describe('checking the computer when the app opens', () => {
  const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  const broken = [item('RUNTIME_NODE', { state: 'fail', details: { installed: false } }), dotenv, item('DISK_SPACE')]

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  /** 打开以后等首页检测完的那一小会儿。 */
  async function opened() {
    await vi.advanceTimersByTimeAsync(10_000)
  }
  const readMessages = (fixture: ReturnType<typeof createFixture>) => fixture.runtime.messages!.read()

  it('does it once by itself, reuses what the home page found, and leaves one message', async () => {
    const runCheck = vi.fn(async () => report(broken))
    const fixture = createFixture({ runCheck }, lease, 'win32', { checkOnStartup: true })
    const heard = vi.fn()
    fixture.runtime.messages!.subscribe(heard)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(runCheck).not.toHaveBeenCalled()
    await opened()
    expect(runCheck).toHaveBeenCalledExactlyOnceWith({ reuseRecentScan: true }, expect.any(Function))
    const messages = await readMessages(fixture)
    expect(messages).toMatchObject([{ category: 'waiting', title: '运行环境有 2 项需要处理', at: '2026-12-26T11:00:00.000Z', target: { kind: 'diagnosis' } }])
    expect(heard.mock.calls).toEqual([[messages]])
    fixture.runtime.transitionSettled?.()
    await opened()
    expect(runCheck).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the customer has not turned it on, or finds nothing to say', async () => {
    const runCheck = vi.fn(async () => report(broken))
    const off = createFixture({ runCheck })
    await opened()
    expect(runCheck).not.toHaveBeenCalled()
    expect(await readMessages(off)).toEqual([])

    const healthy = createFixture({ runCheck: async () => report([item('DISK_SPACE'), item('RUNTIME_PYTHON', { state: 'warn', details: { installed: false } })]) }, lease, 'win32', { checkOnStartup: true })
    await opened()
    expect((await healthy.state()).run.status).toBe('done')
    expect(await readMessages(healthy)).toEqual([])
  })

  it('waits until somebody is signed in', async () => {
    const runCheck = vi.fn(async () => report(broken))
    const fixture = createFixture({ runCheck }, null, 'win32', { checkOnStartup: true })
    await opened()
    expect(runCheck).not.toHaveBeenCalled()
    fixture.account.lease = lease
    fixture.runtime.transitionSettled?.()
    await opened()
    expect(await readMessages(fixture)).toHaveLength(1)
  })

  it('keeps the message until everything is fixed, and the same key for the same problems', async () => {
    let found = broken
    const runCheck = vi.fn(async () => report(found))
    const fixture = createFixture({ runCheck }, lease, 'win32', { checkOnStartup: true })
    await opened()
    const [{ key }] = await readMessages(fixture)
    found = [dotenv, item('RUNTIME_NODE')]
    await fixture.service.startCheck()
    expect(await readMessages(fixture)).toHaveLength(1)
    await opened()
    expect(await readMessages(fixture)).toMatchObject([{ key, title: '运行环境有 1 项需要处理' }])
    found = [item('RUNTIME_NODE')]
    await fixture.service.startCheck()
    await opened()
    expect(await readMessages(fixture)).toEqual([])

    const nextTime = createFixture({ runCheck: async () => report([...broken].reverse()) }, lease, 'win32', { checkOnStartup: true })
    await opened()
    expect(await readMessages(nextTime)).toMatchObject([{ key }])
  })

  it('leaves nothing to the next person, and stays out of a check the customer started', async () => {
    const runCheck = vi.fn(async () => report(broken))
    const fixture = createFixture({ runCheck }, lease, 'win32', { checkOnStartup: true })
    await opened()
    fixture.runtime.accountChanged?.({ lease: null, previous: lease, userChanged: true })
    expect(await readMessages(fixture)).toEqual([])

    let finish: () => void = () => undefined
    const busy = vi.fn(() => new Promise<DiagnosticsReport>((resolve) => { finish = () => resolve(report(broken)) }))
    const own = createFixture({ runCheck: busy }, lease, 'win32', { checkOnStartup: true })
    await own.service.startCheck()
    await opened()
    finish()
    await opened()
    expect(busy).toHaveBeenCalledTimes(1)
    expect(await readMessages(own)).toEqual([])
  })
})
