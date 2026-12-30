import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMacCodexSettings } from './agents/codex-settings'
import { AppSettingsStore, type RelayToolRouteStatus } from './app-settings'
import type { ProviderId } from './catalog'
import { inspectProviderConfig, providerConfigPaths, saveProviderConfig } from './config-files'
import {
  createRelayEndpointRoutingSnapshot,
  createToolRouteRoutingSnapshot,
  relayProviderBaseUrls,
  relayRouteSiteIds,
  type RelayEndpointId,
  type RelayRouteSiteId,
} from './relay-sites'
import type { RelayRouteChange } from './relay-route-controller'
import type { RunningToolsReport } from './running-tools'
import { createSystemService, type SystemServiceOptions, type ToolRouteFollowRequest } from './system-service'
import { ToolConfigOwnershipStore } from './tool-config-ownership'
import { createToolRouteFollowStore, toolRouteRetryDelayMs } from './tool-route-follow-state'

const primary = relayProviderBaseUrls('solov', 'primary')
const direct = relayProviderBaseUrls('solov', 'direct')
const owner = JSON.stringify(['solov', 9])
const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

interface Timer {
  callback: () => void
  delayMs: number
}

async function fixture(options: {
  platform?: NodeJS.Platform
  providers?: ProviderId[]
  owned?: boolean
  mode?: 'targeted' | 'merge'
  siteId?: RelayRouteSiteId
  configSiteId?: RelayRouteSiteId
  report?: RunningToolsReport
  log?: ReturnType<typeof vi.fn>
  /** xm 三线路：line 是工具线路，管理工具自己走的应用线路另给（appLine）。 */
  appLine?: RelayEndpointId
} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-tool-route-')))
  temporaryDirectories.push(root)
  const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') }
  const ownership = new ToolConfigOwnershipStore(path.join(root, 'tool-config-ownership'))
  const siteId = options.siteId ?? 'solov'
  const from = relayProviderBaseUrls(options.configSiteId ?? siteId, 'primary')
  const account: { current: string | null; revision: number } = { current: JSON.stringify([siteId, 9]), revision: 1 }
  const providers = options.providers ?? ['codex']
  for (const provider of providers) {
    saveProviderConfig(provider, 'sk-route-fixture', 'fixture-model', 'reset', roots, {}, from)
    if (options.owned !== false) await ownership.write(provider, inspectProviderConfig(provider, roots, from), 'account', account.current, 2)
  }
  const line: { current: RelayEndpointId; settled: boolean } = { current: 'direct', settled: true }
  const toolStatus: { current: RelayToolRouteStatus | undefined } = { current: undefined }
  function applicationLines() {
    return createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: options.appLine ?? 'direct', settled: true } })).lines()
  }
  const timers: Timer[] = []
  const clock = { now: 1_000_000_000_000 }
  const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'fixture-model' }] }))
  const followed = vi.fn()
  const payloadRestart = vi.fn()
  const report = options.report ?? { running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }
  const inspectRunning = vi.fn(async (_providers: readonly ProviderId[]) => report)
  const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
    platform: options.platform,
    managerDataDirectory: root,
    providerRoots: roots,
    getExternalClientAccountId: () => account.current,
    getExternalClientSessionRevision: () => account.revision,
    getRelaySiteId: () => siteId,
    ...(options.appLine
      ? {
          relayEndpointRouting: createToolRouteRoutingSnapshot({}, applicationLines, () => ({ line: line.current, settled: line.settled })),
          relayToolRouting: { applicationLines, status: () => toolStatus.current },
        }
      : { relayEndpointRouting: createRelayEndpointRoutingSnapshot({}, () => ({ [siteId]: { line: line.current, settled: line.settled } })) }),
    relayFetch,
    resolveCliInstallation: async () => null,
    inspectCodexDesktopForModelCatalog: async () => ({ installed: false, version: null }),
    inspectRunningToolsForRouteHint: inspectRunning,
    getToolRouteRewriteMode: () => options.mode ?? 'targeted',
    onToolRouteFollowed: followed,
    onCodexPayloadRestart: payloadRestart,
    scheduleToolRoute: (callback, delayMs) => {
      const timer = { callback, delayMs }
      timers.push(timer)
      return () => {
        const index = timers.indexOf(timer)
        if (index !== -1) timers.splice(index, 1)
      }
    },
    toolRouteNow: () => clock.now,
    ...(options.log ? { runtimeLog: { log: options.log } as unknown as SystemServiceOptions['runtimeLog'] } : {}),
  })
  function follow(request: ToolRouteFollowRequest) {
    if (!service.followToolRoutes) throw new Error('followToolRoutes missing')
    return service.followToolRoutes(request)
  }
  function read(provider: ProviderId = 'codex') {
    const file = providerConfigPaths(provider, roots)[provider === 'gemini' ? 1 : 0]
    return fs.readFileSync(file, 'utf8')
  }
  function overwrite(content: string, provider: ProviderId = 'codex') {
    fs.writeFileSync(providerConfigPaths(provider, roots)[provider === 'gemini' ? 1 : 0], content)
  }
  function notePayloadRestart(stillCurrent?: () => boolean) {
    if (!service.noteCodexPayloadRestart) throw new Error('noteCodexPayloadRestart missing')
    return service.noteCodexPayloadRestart(stillCurrent)
  }
  return { root, roots, service, follow, read, overwrite, ownership, line, timers, clock, account, relayFetch, followed, payloadRestart, notePayloadRestart, toolStatus, inspectRunning }
}

describe('tool route follow', () => {
  it.each(['targeted', 'merge'] as const)('recognizes a Mac window from before a background %s rewrite without opening the agents page', async mode => {
    const f = await fixture({ platform: 'darwin', mode })
    f.service.bindToolRouteAccount?.({ backup: async () => {} })
    const launched = Date.now() - 1000
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: ['codex'] })
    const check = createMacCodexSettings(f.root, f.roots)
    expect(await check(launched)).toBe('outdated')
    expect(await check('stopped')).toBe('current')
  })

  it('observes an automatic Mac credential update without a page subscription', async () => {
    const f = await fixture({ platform: 'darwin' })
    f.line.current = 'primary'
    const launched = Date.now() - 1000
    await f.service.saveConfig({
      provider: 'codex', apiKey: 'fixture-new-account', model: 'fixture-model', mode: 'merge',
    }, false, undefined, { source: 'account', automatic: true })
    expect(await createMacCodexSettings(f.root, f.roots)(launched)).toBe('outdated')
  })

  it('leaves the retired Gemini CLI on the line it was last written with', async () => {
    const f = await fixture({ providers: ['gemini'] })
    const before = f.read('gemini')
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: [] })
    expect(f.read('gemini')).toBe(before)
    expect(f.followed).not.toHaveBeenCalled()
  })

  it.each(['claude', 'codex', 'grok'] satisfies ProviderId[])(
    'moves an owned %s config to the current line without asking for models or touching the key', async (provider) => {
      const f = await fixture({ providers: [provider] })
      const before = f.read(provider)
      expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: [provider] })
      expect(f.read(provider)).toBe(before.split(primary[provider]).join(direct[provider]))
      expect(f.relayFetch).not.toHaveBeenCalled()
      const summary = f.service.getConfig(false).providers[provider]
      expect(summary.actualBaseUrl).toBe(direct[provider])
      expect(summary.configurationOwnership).toBe('account')
      expect(summary.relayLine).toBe('direct')
      // 模板版本号原样带过去，开机不会再当成模板落后补一遍。
      expect(f.ownership.templateRevision(provider, inspectProviderConfig(provider, f.roots, direct))).toBe(2)
      expect(f.followed).toHaveBeenCalledTimes(1)
    },
  )

  it('keeps one whole backup of the original before the first rewrite only', async () => {
    const f = await fixture()
    const backup = vi.fn(async () => undefined)
    f.service.bindToolRouteAccount?.({ backup })
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: ['codex'] })
    f.line.current = 'primary'
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: ['codex'] })
    expect(backup).toHaveBeenCalledTimes(1)
    expect(backup).toHaveBeenCalledWith('codex')
  })

  it.each(['account', 'key'] as const)('keeps a fresh original after a change of %s but not for another line change', async (change) => {
    const f = await fixture({ providers: ['claude'] })
    const snapshot = () => ({ owner: f.account.current, content: f.read('claude') })
    const backups: ReturnType<typeof snapshot>[] = []
    f.service.bindToolRouteAccount?.({ backup: async () => { backups.push(snapshot()) } })
    const first = snapshot()
    const follow = () => f.follow({ reason: 'route-changed', providers: ['claude'] })
    expect(await follow()).toEqual({ rewritten: ['claude'] })
    expect(backups).toEqual([first])

    // 每次只变一项，确保同密钥换账号和同账号换密钥都会重新备份。
    if (change === 'account') f.account.current = JSON.stringify(['solov', 10])
    else saveProviderConfig('claude', 'sk-route-replacement', 'fixture-model', 'reset', f.roots, {}, direct)
    const replacement = inspectProviderConfig('claude', f.roots, direct)
    await f.ownership.write('claude', replacement, 'account', f.account.current, 2)
    const second = snapshot()
    f.line.current = 'primary'
    expect(await follow()).toEqual({ rewritten: ['claude'] })
    expect(backups).toEqual([first, second])
    f.line.current = 'direct'
    expect(await follow()).toEqual({ rewritten: ['claude'] })
    expect(backups).toEqual([first, second])
  })

  it.each(['primary', 'direct'] as const)('never reclaims a replaced key from an old revert record on %s', async (line) => {
    const f = await fixture({ providers: ['claude'] })
    const original = f.read('claude')
    expect(await f.follow({ reason: 'route-changed', providers: ['claude'] })).toEqual({ rewritten: ['claude'] })
    saveProviderConfig('claude', 'sk-route-replacement', 'fixture-model', 'reset', f.roots, {}, direct)
    const replacement = inspectProviderConfig('claude', f.roots, direct)
    expect(replacement.apiKey).toBe('sk-route-replacement')
    await f.ownership.write('claude', replacement, 'account', owner, 2)

    // 外部工具恢复了第一把密钥和旧地址。即使线路也切回去了，客户最后确认的仍是第二把密钥。
    f.overwrite(original, 'claude')
    f.line.current = line
    const restored = inspectProviderConfig('claude', f.roots, primary)
    expect(f.ownership.read('claude', restored, owner)).toBe('changed')
    expect(await f.follow({ reason: 'route-changed', providers: ['claude'] })).toEqual({ rewritten: [] })
    expect(f.read('claude')).toBe(original)
    expect(f.ownership.read('claude', restored, owner)).toBe('changed')
    expect(f.ownership.read('claude', replacement, owner)).toBe('account')
    const record = createToolRouteFollowStore(path.join(f.root, 'tool-route-follow')).read().providers.claude
    expect(record?.reverts ?? []).toEqual([])
    expect(record?.managedElsewhere).not.toBe(true)
    expect(f.timers).toEqual([])
  })

  it('does not touch a config the account did not write, and does not retry it', async () => {
    const f = await fixture({ owned: false })
    const before = f.read()
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: [] })
    expect(f.read()).toBe(before)
    expect(f.timers).toEqual([])
  })

  describe.each(relayRouteSiteIds)('on %s', (siteId) => {
    it.each(['targeted', 'merge'] as const)('follows a settled fault switch in the main process in %s mode', async (mode) => {
      const providers: ProviderId[] = ['claude', 'codex', 'grok']
      const report: RunningToolsReport = { running: ['codex', 'grok'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }
      const f = await fixture({ siteId, mode, providers, report })
      const target = relayProviderBaseUrls(siteId, 'direct')
      const originals = providers.map((provider) => ({ provider, content: f.read(provider) }))
      const backups: typeof originals = []
      f.service.bindToolRouteAccount?.({ backup: async (provider) => { backups.push({ provider, content: f.read(provider) }) } })
      expect(await f.follow({ reason: 'route-changed', fault: true })).toEqual({ rewritten: providers })
      expect(backups).toEqual(originals)
      const summaries = f.service.getConfig(false).providers
      for (const provider of providers) {
        expect(inspectProviderConfig(provider, f.roots, target)).toMatchObject({
          actualBaseUrl: target[provider], apiKey: 'sk-route-fixture', model: 'fixture-model',
        })
        expect(summaries[provider]).toMatchObject({ configurationOwnership: 'account', relayLine: 'direct' })
      }
      if (mode === 'merge') {
        expect(f.service.readStoredConfig().toolRouteRewrite).toBe('merge')
        expect(f.relayFetch).toHaveBeenCalledWith(`${target.claude}/v1/models`, expect.any(Object))
      } else expect(f.relayFetch).not.toHaveBeenCalled()
      expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual({
        id: f.clock.now, codex: { cli: true, desktop: null, canRestartDesktop: false }, grok: 'running',
      })
      expect(f.inspectRunning).toHaveBeenCalledTimes(1)
      expect(f.inspectRunning).toHaveBeenCalledWith(['codex', 'grok'])
      expect(f.followed).toHaveBeenCalledTimes(1)
      expect(f.timers.map((timer) => timer.delayMs)).toEqual([60_000])
    })

    it('waits for the selected line to settle before rewriting a confirmed account config', async () => {
      const f = await fixture({ siteId })
      const before = f.read()
      f.line.settled = false
      expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: [] })
      expect(f.read()).toBe(before)
      expect(f.timers).toEqual([])
      f.line.settled = true
      expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: ['codex'] })
      expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe(relayProviderBaseUrls(siteId, 'direct').codex)
    })

    it('neither follows nor requests confirmation for an address from another site', async () => {
      const f = await fixture({ siteId, configSiteId: siteId === 'solov' ? 'solov-api' : 'solov', owned: false })
      const before = f.read()
      expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: [] })
      expect(f.read()).toBe(before)
      expect(f.service.getConfig(false).providers.codex.relayRouteState).toBeUndefined()
    })
  })

  it.each(['missing', 'failed'] as const)('preserves the original config when the merge backup is %s', async (reason) => {
    const f = await fixture({ mode: 'merge' })
    const before = f.read()
    const backup = vi.fn(async () => { throw new Error('fixture backup failed') })
    if (reason === 'failed') f.service.bindToolRouteAccount?.({ backup })
    expect(await f.follow({ reason: 'route-changed', fault: true })).toEqual({ rewritten: [] })
    if (reason === 'failed') expect(backup).toHaveBeenCalledWith('codex')
    expect(f.read()).toBe(before)
    expect(f.ownership.read('codex', inspectProviderConfig('codex', f.roots, primary), owner)).toBe('account')
    expect(f.relayFetch).not.toHaveBeenCalled()
    expect(f.inspectRunning).not.toHaveBeenCalled()
    expect(f.followed).not.toHaveBeenCalled()
  })

  it.each(['round', 'owner', 'session'] as const)('discards the write if the %s changes during backup', async (reason) => {
    const f = await fixture()
    const before = f.read()
    let current = true
    const backup = vi.fn(async () => {
      if (reason === 'round') current = false
      if (reason === 'owner') f.account.current = JSON.stringify(['solov', 10])
      if (reason === 'session') f.account.revision++
    })
    f.service.bindToolRouteAccount?.({ backup })
    expect(await f.follow({ reason: 'route-changed', fault: true, isCurrent: () => current })).toEqual({ rewritten: [] })
    expect(backup).toHaveBeenCalledWith('codex')
    expect(f.read()).toBe(before)
    expect(f.ownership.read('codex', inspectProviderConfig('codex', f.roots, primary), owner)).toBe('account')
    expect(f.timers).toEqual([])
    expect(f.followed).not.toHaveBeenCalled()
    expect(f.inspectRunning).not.toHaveBeenCalled()
  })

  it.each(['login file', 'source record'] as const)('drops the staged write if the %s changes right before the replacement', async (reason) => {
    const f = await fixture()
    f.service.bindToolRouteAccount?.({ backup: async () => undefined })
    const before = f.read()
    const [config, login] = providerConfigPaths('codex', f.roots)
    const settled = new Set(fs.readdirSync(path.dirname(config)))
    const records = path.join(f.root, 'tool-config-ownership')
    let changed = false
    // 备份、临时文件已经写在旁边、还没替换的那一刻，客户换了登录文件，或者选了别的来源。
    const isCurrent = () => {
      if (!changed && fs.readdirSync(path.dirname(config)).some((name) => !settled.has(name))) {
        changed = true
        if (reason === 'login file') fs.writeFileSync(login, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-customer-own' }))
        else for (const name of fs.readdirSync(records)) fs.writeFileSync(path.join(records, name), '{}')
      }
      return true
    }
    expect(await f.follow({ reason: 'route-changed', isCurrent })).toEqual({ rewritten: [] })
    expect(changed).toBe(true)
    expect(f.read()).toBe(before)
    if (reason === 'login file') expect(fs.readFileSync(login, 'utf8')).toContain('sk-customer-own')
    expect(f.followed).not.toHaveBeenCalled()
  })

  // 转义过的地址：读得出是本站线路，定点改写认不出这种写法。
  it('leaves an escaped address alone in targeted mode and moves it in merge mode', async () => {
    const escaped = primary.codex.replace('https', '\\u0068ttps')
    for (const mode of ['targeted', 'merge'] as const) {
      const f = await fixture({ mode })
      const backup = vi.fn(async () => undefined)
      f.service.bindToolRouteAccount?.({ backup })
      f.overwrite(f.read().replaceAll(primary.codex, escaped))
      const before = f.read()
      expect(before).toContain('\\u0068ttps')
      expect(inspectProviderConfig('codex', f.roots, primary).actualBaseUrl).toBe(primary.codex)
      const merged = mode === 'merge'
      expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: merged ? ['codex'] : [] })
      expect(backup).toHaveBeenCalledTimes(merged ? 1 : 0)
      if (!merged) {
        expect(f.read()).toBe(before)
        continue
      }
      const after = inspectProviderConfig('codex', f.roots, direct)
      expect(after).toMatchObject({ actualBaseUrl: direct.codex, apiKey: 'sk-route-fixture', model: 'fixture-model' })
      expect(f.ownership.read('codex', after, owner)).toBe('account')
    }
  })

  it('does not merge a config whose address was never located', async () => {
    const f = await fixture({ mode: 'merge', providers: ['grok'] })
    const backup = vi.fn(async () => undefined)
    f.service.bindToolRouteAccount?.({ backup })
    f.overwrite(f.read('grok').replace(/^default = .*$/m, ''), 'grok')
    const before = f.read('grok')
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: [] })
    expect(f.read('grok')).toBe(before)
    expect(backup).not.toHaveBeenCalled()
  })

  it('follows a config whose comments are not UTF-8', async () => {
    const f = await fixture({ providers: ['grok'] })
    f.service.bindToolRouteAccount?.({ backup: async () => undefined })
    const [file] = providerConfigPaths('grok', f.roots)
    // 「# 备注」的 GBK 字节。
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0x23, 0x20, 0xb1, 0xb8, 0xd7, 0xa2, 0x0a]), fs.readFileSync(file)]))
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: ['grok'] })
    expect(f.service.getConfig(false).providers.grok).toMatchObject({ actualBaseUrl: direct.grok, configurationOwnership: 'account' })
    expect(f.timers.map((timer) => timer.delayMs)).toEqual([60_000])
  })

  it('moves a reverted config again once, then stops after the second revert within a day', async () => {
    const log = vi.fn()
    const f = await fixture({ log })
    const original = f.read()
    await f.follow({ reason: 'route-changed' })
    const moved = f.read()
    f.overwrite(original)
    expect(await f.follow({ reason: 'verify', providers: ['codex'] })).toEqual({ rewritten: ['codex'] })
    expect(f.read()).toBe(moved)
    expect(log).toHaveBeenCalledWith('warn', 'config', 'route.reverted', expect.any(String), { provider: 'codex' })

    f.clock.now += 60_000
    f.overwrite(original)
    expect(await f.follow({ reason: 'verify', providers: ['codex'] })).toEqual({ rewritten: [] })
    expect(f.read()).toBe(original)
    expect(f.service.getConfig(false).providers.codex.relayRouteState).toBe('managed-elsewhere')
    expect(log).toHaveBeenCalledWith('warn', 'config', 'route.managed-elsewhere', expect.any(String), { provider: 'codex' })
  })

  it('counts a revert onto the current line as the account own config, not a fight', async () => {
    const f = await fixture()
    const original = f.read()
    await f.follow({ reason: 'route-changed' })
    f.line.current = 'primary'
    f.overwrite(original)
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: [] })
    const summary = f.service.getConfig(false).providers.codex
    expect(summary.configurationOwnership).toBe('account')
    expect(summary.relayRouteState).toBeUndefined()
  })

  it('checks back a minute after a rewrite', async () => {
    const f = await fixture()
    await f.follow({ reason: 'route-changed' })
    expect(f.timers.map((timer) => timer.delayMs)).toEqual([60_000])
  })

  it('does not let a stale verification callback consume the next recheck', async () => {
    const f = await fixture()
    const original = f.read()
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: ['codex'] })
    const [stale] = f.timers
    const moved = f.read()
    f.line.current = 'primary'
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: ['codex'] })
    expect(f.timers.map((timer) => timer.delayMs)).toEqual([60_000])
    const [current] = f.timers.splice(0)
    f.overwrite(moved)
    f.clock.now += 60_000
    // 旧回调即使已经排队，也不能清掉新一轮的待复核名单。
    stale.callback()
    current.callback()
    await f.follow({ reason: 'verify', providers: ['grok'] })
    expect(f.read()).toBe(original)
    expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
  })

  it('retries a transient failure every five minutes and gives up after twelve', async () => {
    const log = vi.fn()
    const f = await fixture({ log })
    // 文件被别的程序占住、读不出来：这里用一个读不了的目录顶替配置文件。
    const [config] = providerConfigPaths('codex', f.roots)
    fs.rmSync(config)
    fs.mkdirSync(config)
    await f.follow({ reason: 'route-changed' })
    for (let attempt = 1; attempt < 12; attempt += 1) {
      expect(f.timers.map((timer) => timer.delayMs)).toEqual([toolRouteRetryDelayMs])
      const [timer] = f.timers.splice(0)
      timer.callback()
      await vi.waitFor(() => expect(log.mock.calls.filter((call) => call[2] === 'route.follow-failed')).toHaveLength(attempt + 1))
      await vi.waitFor(() => expect(f.timers.length + log.mock.calls.filter((call) => call[2] === 'route.retry-exhausted').length).toBe(1))
    }
    expect(f.timers).toEqual([])
    expect(log).toHaveBeenCalledWith('warn', 'config', 'route.retry-exhausted', expect.any(String), { provider: 'codex' })
  })

  it('asks open tools to restart after a fault switch, once a day per tool, then only tags them', async () => {
    const f = await fixture({ providers: ['claude', 'codex'], report: { running: ['codex'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false } })
    await f.follow({ reason: 'route-changed', fault: true })
    const hint = f.service.readStoredConfig().toolRouteRestartHint
    expect(hint).toEqual({ id: f.clock.now, codex: { cli: true, desktop: null, canRestartDesktop: false } })

    f.clock.now += 10 * 60 * 1000
    f.line.current = 'primary'
    await f.follow({ reason: 'route-changed', fault: true })
    expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual(hint)
    expect(f.service.getConfig(false).providers.codex.relayRouteState).toBe('restart')
    // Claude Code 每次请求都重读配置，不提示也不标。
    expect(f.service.getConfig(false).providers.claude.relayRouteState).toBeUndefined()

    // 提示只给界面半小时。
    f.clock.now += 20 * 60 * 1000
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
  })

  // 因为连不上换的线路，第一次没改成（文件被占住这类）、过五分钟重试才改成（D21）：开着的工具照样要提示重开。
  describe('when the fault switch only lands on a retry', () => {
    const codexRunning: RunningToolsReport = { running: ['codex'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }

    // 用一个读不了的目录顶替配置文件；返回把原样放回去的那一步。
    function breakConfig(f: Awaited<ReturnType<typeof fixture>>, provider: ProviderId = 'codex') {
      const [config] = providerConfigPaths(provider, f.roots)
      const content = fs.readFileSync(config, 'utf8')
      fs.rmSync(config)
      fs.mkdirSync(config)
      return () => {
        fs.rmSync(config, { recursive: true })
        fs.writeFileSync(config, content)
      }
    }

    // 到点重试一次，等这一轮真改完（改完、提示定了才叫 onToolRouteFollowed），不靠 vi.waitFor 的默认一秒。
    async function retryNow(f: Awaited<ReturnType<typeof fixture>>) {
      const timer = f.timers.find((candidate) => candidate.delayMs === toolRouteRetryDelayMs)
      if (!timer) throw new Error('no retry scheduled')
      f.timers.splice(f.timers.indexOf(timer), 1)
      f.clock.now += toolRouteRetryDelayMs
      const done = new Promise<void>((resolve) => { f.followed.mockImplementationOnce(() => resolve()) })
      timer.callback()
      await done
    }

    it('asks the open tool to restart once the retry rewrites its config', async () => {
      const log = vi.fn()
      const f = await fixture({ report: codexRunning, log })
      const repair = breakConfig(f)
      expect(await f.follow({ reason: 'route-changed', fault: true })).toEqual({ rewritten: [] })
      expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
      repair()
      await retryNow(f)
      expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe(direct.codex)
      expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual({ id: f.clock.now, codex: { cli: true, desktop: null, canRestartDesktop: false } })
      // 客服从日志看得出这一下是连不上那次换线的补写。
      expect(log).toHaveBeenCalledWith('info', 'config', 'route.followed', expect.any(String), expect.objectContaining({
        provider: 'codex', reason: 'retry', fault: true, readback: true,
      }))
      expect(log.mock.calls.filter((call) => call[2] === 'route.restart-hint')).toHaveLength(1)
    })

    // Codex 不管开没开都会提一句（编辑器插件看不出开没开），所以拿 Grok 看「关了不提」。
    it('says nothing when the tool is already closed by the time the retry lands', async () => {
      const f = await fixture({ providers: ['grok'] })
      const repair = breakConfig(f, 'grok')
      await f.follow({ reason: 'route-changed', fault: true })
      repair()
      await retryNow(f)
      expect(f.service.getConfig(false).providers.grok.actualBaseUrl).toBe(direct.grok)
      expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
      expect(f.service.getConfig(false).providers.grok.relayRouteState).toBeUndefined()
    })

    it('still says nothing for a retry of a switch made by choice', async () => {
      const f = await fixture({ report: codexRunning })
      const repair = breakConfig(f)
      await f.follow({ reason: 'route-changed' })
      repair()
      await retryNow(f)
      expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe(direct.codex)
      expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    })

    it('forgets the fault once the route changes again by choice before the retry', async () => {
      const f = await fixture({ report: codexRunning })
      const repair = breakConfig(f)
      await f.follow({ reason: 'route-changed', fault: true })
      await f.follow({ reason: 'route-changed' })
      repair()
      await retryNow(f)
      expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    })

    it('does not let a stale retry rewrite another account or carry the fault over to it', async () => {
      const f = await fixture({ report: codexRunning })
      const repair = breakConfig(f)
      await f.follow({ reason: 'route-changed', fault: true })
      repair()
      // 换了个账号，它也替 Codex 写好了配置。旧定时器不能替它改，等新账号自己跟线。
      f.account.current = JSON.stringify(['solov', 10])
      await f.ownership.write('codex', inspectProviderConfig('codex', f.roots, primary), 'account', f.account.current, 2)
      const [timer] = f.timers.splice(0)
      expect(timer.delayMs).toBe(toolRouteRetryDelayMs)
      timer.callback()
      // 在同一写队列里检查另一家，等旧定时器排入的写操作结束。
      await f.follow({ reason: 'verify', providers: ['grok'] })
      expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe(primary.codex)
      expect(f.followed).not.toHaveBeenCalled()
      expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: ['codex'] })
      expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe(direct.codex)
      expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    })

    it('keeps the pending tool apart from the others: each is asked once, by its own round', async () => {
      const f = await fixture({ providers: ['codex', 'grok'], report: { ...codexRunning, running: ['codex', 'grok'] } })
      const repair = breakConfig(f, 'codex')
      expect(await f.follow({ reason: 'route-changed', fault: true })).toEqual({ rewritten: ['grok'] })
      expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual({ id: f.clock.now, grok: 'running' })
      // 中间另一轮只看 Grok（一分钟后回头看那次）：不冲掉 Codex 还欠着的那句。
      expect(await f.follow({ reason: 'verify', providers: ['grok'] })).toEqual({ rewritten: [] })
      repair()
      await retryNow(f)
      expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual({ id: f.clock.now, codex: { cli: true, desktop: null, canRestartDesktop: false } })
      // 改完以后再回头看，在线路上就不再动，也不再提。
      const hint = f.service.readStoredConfig().toolRouteRestartHint
      expect(await f.follow({ reason: 'verify', providers: ['codex', 'grok'] })).toEqual({ rewritten: [] })
      expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual(hint)
    })
  })

  it('does not ask when the route moved by choice rather than a fault', async () => {
    const f = await fixture({ report: { running: ['codex'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false } })
    await f.follow({ reason: 'route-changed' })
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(f.service.getConfig(false).providers.codex.relayRouteState).toBeUndefined()
  })

  it('only tags the tool when restart hints are turned off', async () => {
    const f = await fixture({ report: { running: ['codex'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false } })
    await f.service.updateStoredConfig({ version: 2, toolRouteRestartHints: false })
    await f.follow({ reason: 'route-changed', fault: true })
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(f.service.getConfig(false).providers.codex.relayRouteState).toBe('restart')
  })
})

// 旧配置只有本机缓存的密钥能对上，也无法证明客户授权过这份文件。主进程在界面打开前就会跟线。
describe('tool route follow for a config written before source records existed', () => {
  function bindAccountKeys(f: Awaited<ReturnType<typeof fixture>>, keys: Partial<Record<ProviderId, string>>) {
    const backup = vi.fn(async (_provider: ProviderId) => undefined)
    f.service.bindToolRouteAccount?.({
      backup,
      accountKeyMatches: async (provider, apiKey) => keys[provider] === apiKey,
    })
    return backup
  }

  function ownershipRecords(f: Awaited<ReturnType<typeof fixture>>) {
    const directory = path.join(f.root, 'tool-config-ownership')
    if (!fs.existsSync(directory)) return {}
    return Object.fromEntries(fs.readdirSync(directory).map((name) => [name, fs.readFileSync(path.join(directory, name), 'utf8')]))
  }

  it.each(['claude', 'codex', 'grok'] satisfies ProviderId[])(
    'requires confirmation for an unrecorded %s at startup even when its key is cached', async (provider) => {
      const log = vi.fn()
      const f = await fixture({ providers: [provider], owned: false, log })
      const backup = bindAccountKeys(f, { [provider]: 'sk-route-fixture' })
      const before = f.read(provider)
      expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: [] })
      expect(f.read(provider)).toBe(before)
      expect(backup).not.toHaveBeenCalled()
      const cached = { id: 1, provider, group: 'fixture', name: 'fixture', key: 'sk-route-fixture' }
      const summary = f.service.getConfig(false, [cached]).providers[provider]
      expect(summary.configurationAccountMatched).toBe(true)
      expect(summary.actualBaseUrl).toBe(primary[provider])
      expect(summary.relayLine).toBe('primary')
      expect(summary.relayRouteState).toBe('needs-confirmation')
      expect(summary.configurationOwnership).toBe('unknown')
      expect(ownershipRecords(f)).toEqual({})
      expect(log.mock.calls.some((call) => call[2] === 'route.followed')).toBe(false)
      expect(f.timers).toEqual([])
      expect(await f.follow({ reason: 'verify', providers: [provider] })).toEqual({ rewritten: [] })
      expect(f.read(provider)).toBe(before)
    },
  )

  it('keeps an old record it cannot vouch for exactly as it was', async () => {
    const f = await fixture({ owned: false })
    bindAccountKeys(f, { codex: 'sk-route-fixture' })
    // 别的账号的记录和当前账号缓存里的密钥都不能代替客户确认。
    await f.ownership.write('codex', inspectProviderConfig('codex', f.roots, primary), 'account', JSON.stringify(['solov', 8]), 2)
    const records = ownershipRecords(f)
    const before = f.read()
    expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: [] })
    expect(f.read()).toBe(before)
    expect(ownershipRecords(f)).toEqual(records)
    expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('unknown')
  })

  it('leaves an unrecorded config alone when its key is not the one the account issued for that tool', async () => {
    const f = await fixture({ providers: ['codex', 'grok'], owned: false })
    // Codex 那把不是当前账号签的；Grok 那把是当前账号签给 Claude Code 的，不算它的。
    bindAccountKeys(f, { codex: 'sk-route-other', claude: 'sk-route-fixture' })
    const codex = f.read('codex')
    const grok = f.read('grok')
    expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: [] })
    expect(f.read('codex')).toBe(codex)
    expect(f.read('grok')).toBe(grok)
    expect(f.timers).toEqual([])
  })

  it('leaves a config the customer filled in by hand alone, even after it changed', async () => {
    const f = await fixture({ providers: ['codex', 'grok'], owned: false })
    bindAccountKeys(f, { codex: 'sk-route-fixture', grok: 'sk-route-fixture' })
    await f.ownership.write('codex', inspectProviderConfig('codex', f.roots, primary), 'manual', owner)
    await f.ownership.write('grok', inspectProviderConfig('grok', f.roots, primary), 'manual', owner)
    // Grok 那份之后又被改到了别的线路上：指纹对不上读成「看不出来」，记录上还是手动。
    f.overwrite(f.read('grok').split(primary.grok).join(direct.grok), 'grok')
    f.line.current = 'primary'
    const codex = f.read('codex')
    const grok = f.read('grok')
    expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: [] })
    expect(f.read('codex')).toBe(codex)
    expect(f.read('grok')).toBe(grok)
  })

  it('does not reclaim a reverted config after its source record has gone missing', async () => {
    const f = await fixture()
    bindAccountKeys(f, { codex: 'sk-route-fixture' })
    const original = f.read()
    expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: ['codex'] })
    fs.rmSync(path.join(f.root, 'tool-config-ownership'), { recursive: true })
    f.overwrite(original)
    expect(await f.follow({ reason: 'verify', providers: ['codex'] })).toEqual({ rewritten: [] })
    expect(f.read()).toBe(original)
    expect(f.service.getConfig(false).providers.codex.relayRouteState).toBe('needs-confirmation')
    expect(ownershipRecords(f)).toEqual({})
  })

  it.each(relayRouteSiteIds)('only requests confirmation for a mismatched address on %s and never merges it on a fault', async (siteId) => {
    const f = await fixture({ siteId, mode: 'merge', owned: false, report: { running: ['codex'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false } })
    const before = f.read()
    const backup = bindAccountKeys(f, { codex: 'sk-route-fixture' })
    f.line.current = 'primary'
    expect(await f.follow({ reason: 'startup' })).toEqual({ rewritten: [] })
    expect(f.service.getConfig(false).providers.codex.relayRouteState).toBeUndefined()
    f.line.current = 'direct'
    expect(await f.follow({ reason: 'route-changed', fault: true })).toEqual({ rewritten: [] })
    expect(f.read()).toBe(before)
    expect(f.service.getConfig(false).providers.codex.relayRouteState).toBe('needs-confirmation')
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(backup).not.toHaveBeenCalled()
    expect(f.relayFetch).not.toHaveBeenCalled()
    expect(f.timers).toEqual([])
  })
})

// Codex 有个对话在线路 1 上太大、换到线路 2 以后（codex-payload-limit.ts）：Codex 的配置真跟到线路 2 才提示重开。
describe('codex restart hint after a conversation too large for line 1', () => {
  const codexRunning: RunningToolsReport = { running: ['codex'], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: true }

  it.each(relayRouteSiteIds)('asks to restart only Codex once on %s even when ordinary hints are off', async (siteId) => {
    const f = await fixture({ siteId, providers: ['codex', 'grok'], report: { ...codexRunning, running: ['codex', 'grok'] } })
    await f.service.updateStoredConfig({ version: 2, toolRouteRestartHints: false })
    expect(await f.follow({ reason: 'payload', providers: ['codex'] })).toEqual({ rewritten: ['codex'] })
    // 跟过去这一下不是因为连不上，不出一般的重开提示。
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(await Promise.all([f.notePayloadRestart(), f.notePayloadRestart()])).toEqual([true, true])
    const desktop = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : null
    const hint = { id: f.clock.now, cause: 'payload-too-large', codex: { cli: true, desktop, canRestartDesktop: true } }
    expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual(hint)
    expect(f.payloadRestart).toHaveBeenCalledTimes(1)
    expect(f.followed).toHaveBeenCalled()

    // 跟线通知和会话监听都能走到这里。重复请求返回成功，以免另一边误报新开对话。
    f.clock.now += 1000
    expect(await f.notePayloadRestart()).toBe(true)
    expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual(hint)
    expect(f.payloadRestart).toHaveBeenCalledTimes(1)
    f.clock.now = hint.id + 30 * 60 * 1000
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(await f.notePayloadRestart()).toBe(true)
    expect(f.payloadRestart).toHaveBeenCalledTimes(2)
  })

  it('does not mistake a same-day fault hint for a duplicate payload hint', async () => {
    const f = await fixture({ report: codexRunning })
    await f.follow({ reason: 'route-changed', fault: true })
    const fault = f.service.readStoredConfig().toolRouteRestartHint
    expect(fault?.id).toBe(f.clock.now)
    expect(fault?.cause).toBeUndefined()
    expect(await f.notePayloadRestart()).toBe(true)
    expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual({ ...fault, id: f.clock.now + 1, cause: 'payload-too-large' })
    expect(f.payloadRestart).toHaveBeenCalledTimes(1)
  })

  it.each(['owner', 'session'] as const)('hides an existing payload hint after the %s changes', async (reason) => {
    const f = await fixture({ report: codexRunning })
    expect(await f.follow({ reason: 'payload', providers: ['codex'] })).toEqual({ rewritten: ['codex'] })
    expect(await f.notePayloadRestart()).toBe(true)
    expect(f.service.readStoredConfig().toolRouteRestartHint?.cause).toBe('payload-too-large')
    if (reason === 'owner') f.account.current = JSON.stringify(['solov', 10])
    else f.account.revision++
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
  })

  it.each(['round', 'owner', 'session', 'line', 'config'] as const)('discards a payload hint if the %s changes during the running tools check', async (reason) => {
    const f = await fixture({ report: codexRunning })
    const original = f.read()
    expect(await f.follow({ reason: 'payload', providers: ['codex'] })).toEqual({ rewritten: ['codex'] })
    f.followed.mockClear()
    let current = true
    f.inspectRunning.mockImplementationOnce(async () => {
      if (reason === 'round') current = false
      if (reason === 'owner') f.account.current = JSON.stringify(['solov', 10])
      if (reason === 'session') f.account.revision++
      if (reason === 'line') f.line.current = 'primary'
      if (reason === 'config') f.overwrite(original)
      return codexRunning
    })
    expect(await f.notePayloadRestart(() => current)).toBe(false)
    expect(f.inspectRunning).toHaveBeenCalledWith(['codex'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(f.followed).not.toHaveBeenCalled()
    expect(f.payloadRestart).not.toHaveBeenCalled()
  })

  it.each(['unrecorded', 'manual', 'other owner', 'signed out', 'unsettled', 'managed elsewhere'] as const)('refuses a direct address that is %s', async (reason) => {
    const f = await fixture({ owned: false, report: codexRunning })
    saveProviderConfig('codex', 'sk-route-fixture', 'fixture-model', 'reset', f.roots, {}, direct)
    const config = inspectProviderConfig('codex', f.roots, direct)
    if (reason !== 'unrecorded') await f.ownership.write('codex', config, reason === 'manual' ? 'manual' : 'account', owner)
    if (reason === 'other owner') f.account.current = JSON.stringify(['solov', 10])
    if (reason === 'signed out') f.account.current = null
    if (reason === 'unsettled') f.line.settled = false
    if (reason === 'managed elsewhere') {
      await createToolRouteFollowStore(path.join(f.root, 'tool-route-follow')).write({ version: 1, providers: { codex: { managedElsewhere: true } } })
    }
    expect(await f.notePayloadRestart()).toBe(false)
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(f.payloadRestart).not.toHaveBeenCalled()
  })

  it('does not ask when Codex is still on line 1, managed elsewhere or on its official account', async () => {
    const onLineOne = await fixture({ report: codexRunning })
    onLineOne.line.current = 'primary'
    await onLineOne.follow({ reason: 'payload', providers: ['codex'] })
    expect(await onLineOne.notePayloadRestart()).toBe(false)

    const notOurs = await fixture({ owned: false, report: codexRunning })
    expect(await notOurs.follow({ reason: 'payload', providers: ['codex'] })).toEqual({ rewritten: [] })
    expect(await notOurs.notePayloadRestart()).toBe(false)

    const official = await fixture({ report: codexRunning })
    await official.follow({ reason: 'payload', providers: ['codex'] })
    await official.service.updateStoredConfig({ version: 2, officialProviders: ['codex'] })
    expect(await official.notePayloadRestart()).toBe(false)

    for (const f of [onLineOne, notOurs, official]) {
      expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
      expect(f.payloadRestart).not.toHaveBeenCalled()
    }
  })
})

// xm 三线路：工具配置跟工具线路，设置快照里 relayRouteLines 照旧是管理工具自己那条。
describe('tool line separate from the app line', () => {
  it('moves the tools to the tool line while the app stays on its own line', async () => {
    const f = await fixture({ appLine: 'direct' })
    f.line.current = 'primary'
    // 配置本来就写在 CF：工具线路也是 CF，不用迁，期望地址就是 CF。
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: [] })
    expect(f.service.getConfig(false).providers.codex.baseUrl).toBe(primary.codex)
    f.line.current = 'direct'
    expect(await f.follow({ reason: 'route-changed' })).toEqual({ rewritten: ['codex'] })
    expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe(direct.codex)
  })

  it('reports the app line, the tool line and the tool line status in the settings snapshot', async () => {
    const f = await fixture({ appLine: 'direct' })
    f.line.current = 'primary'
    let settings = f.service.readStoredConfig()
    expect(settings.relayRouteLines?.solov).toEqual({ line: 'direct', settled: true })
    expect(settings.relayToolRouteLines).toEqual({ solov: { line: 'primary', settled: true } })
    expect(settings).not.toHaveProperty('relayToolRouteStatus')
    f.toolStatus.current = { serverSwitching: true }
    settings = await f.service.updateStoredConfig({ version: 2, toolRouteRestartHints: false })
    expect(settings.relayToolRouteStatus).toEqual({ serverSwitching: true })
    // 只读快照不落盘。
    expect(fs.readFileSync(path.join(f.root, 'settings.json'), 'utf8')).not.toMatch(/relayToolRoute|relayRouteLines/)
  })

  it('keeps the old snapshot when no tool line is wired', async () => {
    const f = await fixture()
    expect(f.service.readStoredConfig()).not.toHaveProperty('relayToolRouteLines')
  })
})

// #1061 第 2 条：历史账号的工具配置跟应用线路，换线路由界面整份写入跟过去（saveConfig）。因为连不上换的，
// 这一轮写完（noteRouteFollowRestart）照星芒账号那样提示重开。
describe('legacy account restart hint after a whole rewrite', () => {
  const legacyOwner = JSON.stringify(['solov-api', 9])

  async function legacyFixture(options: {
    providers?: ProviderId[]
    siteId?: 'solov' | 'solov-api'
    change?: RelayRouteChange | null
    report?: RunningToolsReport
  } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-legacy-route-'))
    temporaryDirectories.push(root)
    const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') }
    const siteId = options.siteId ?? 'solov-api'
    const from = relayProviderBaseUrls(siteId, 'primary')
    const ownership = new ToolConfigOwnershipStore(path.join(root, 'tool-config-ownership'))
    const providers = options.providers ?? ['codex']
    for (const provider of providers) {
      saveProviderConfig(provider, 'sk-route-fixture', 'fixture-model', 'reset', roots, {}, from)
      await ownership.write(provider, inspectProviderConfig(provider, roots, from), 'account', legacyOwner, 2)
    }
    const clock = { now: 1_000_000_000_000 }
    const account = { owner: legacyOwner as string | null }
    const change = options.change === undefined
      ? { from: 'primary' as const, to: 'direct' as const, reason: 'health-failed' as const, at: clock.now - 60_000 }
      : options.change
    const lastChange = vi.fn((_siteId: string) => change)
    const followed = vi.fn()
    const payloadRestart = vi.fn()
    const report = options.report ?? { running: ['codex', 'grok'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }
    const inspectRunning = vi.fn(async (_providers: readonly ProviderId[]) => report)
    const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
      managerDataDirectory: root,
      providerRoots: roots,
      getExternalClientAccountId: () => account.owner,
      getRelaySiteId: () => siteId,
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({}, () => ({ [siteId]: { line: 'direct', settled: true } })),
      relayRouteLastChange: lastChange,
      relayFetch: vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'fixture-model' }] })),
      resolveCliInstallation: async () => null,
      inspectCodexDesktopForModelCatalog: async () => ({ installed: false, version: null }),
      inspectRunningToolsForRouteHint: inspectRunning,
      getToolRouteRewriteMode: () => 'merge',
      onToolRouteFollowed: followed,
      onCodexPayloadRestart: payloadRestart,
      toolRouteNow: () => clock.now,
    })
    async function rewrite(provider: ProviderId) {
      await service.saveConfig({ provider, apiKey: '', model: 'fixture-model', mode: 'merge' }, false, undefined, { source: 'account', automatic: true })
      expect(service.getConfig(false).providers[provider].actualBaseUrl).toBe(relayProviderBaseUrls(siteId, 'direct')[provider])
    }
    async function finish(written: ProviderId[]) {
      if (!service.noteRouteFollowRestart) throw new Error('noteRouteFollowRestart missing')
      await service.noteRouteFollowRestart(written)
    }
    return { service, rewrite, finish, clock, account, lastChange, followed, payloadRestart, inspectRunning }
  }

  it('asks open tools to restart once the round after a fault switch is written, in one hint', async () => {
    const f = await legacyFixture({ providers: ['claude', 'codex', 'grok'] })
    for (const provider of ['claude', 'codex', 'grok'] satisfies ProviderId[]) await f.rewrite(provider)
    // 写一家说一家会一句盖一句：整轮写完才说。
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    await f.finish(['claude', 'codex', 'grok'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual({
      id: f.clock.now, codex: { cli: true, desktop: null, canRestartDesktop: false }, grok: 'running',
    })
    // Claude Code 每次请求都重读配置，不问也不提。
    expect(f.inspectRunning).toHaveBeenCalledTimes(1)
    expect(f.inspectRunning).toHaveBeenCalledWith(['codex', 'grok'])
    expect(f.followed).toHaveBeenCalledTimes(1)
    expect(f.lastChange).toHaveBeenCalledWith('solov-api')

    // 说过的不再说：下一轮什么也没跟过去。
    f.clock.now += 1000
    await f.finish(['claude', 'codex', 'grok'])
    expect(f.inspectRunning).toHaveBeenCalledTimes(1)
    expect(f.followed).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: 'the switch back to the preferred line', change: { from: 'direct', to: 'direct', reason: 'recovered', at: 1_000_000_000_000 - 60_000 } },
    { label: 'the first settled line of a run', change: { from: 'primary', to: 'direct', reason: 'startup', at: 1_000_000_000_000 - 60_000 } },
    { label: 'a fault switch older than half an hour', change: { from: 'primary', to: 'direct', reason: 'line-down', at: 1_000_000_000_000 - 31 * 60_000 } },
    { label: 'a fault switch onto another line than the one written', change: { from: 'direct', to: 'primary', reason: 'health-failed', at: 1_000_000_000_000 - 60_000 } },
    { label: 'no switch at all (a fixed line)', change: null },
  ] satisfies Array<{ label: string; change: RelayRouteChange | null }>)('does not ask after $label', async ({ change }) => {
    const f = await legacyFixture({ change })
    await f.rewrite('codex')
    await f.finish(['codex'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(f.inspectRunning).not.toHaveBeenCalled()
    expect(f.followed).not.toHaveBeenCalled()
  })

  it('asks after a line-down switch too', async () => {
    const f = await legacyFixture({ change: { from: 'primary', to: 'direct', reason: 'line-down', at: 1_000_000_000_000 - 60_000 } })
    await f.rewrite('codex')
    await f.finish(['codex'])
    expect(f.service.readStoredConfig().toolRouteRestartHint?.codex).toEqual({ cli: true, desktop: null, canRestartDesktop: false })
  })

  it('asks to restart Codex only after a switch for a conversation too large for line 1', async () => {
    const f = await legacyFixture({
      providers: ['codex', 'grok'],
      change: { from: 'primary', to: 'direct', reason: 'payload-too-large', trigger: 'payload-too-large', at: 1_000_000_000_000 - 60_000 },
    })
    await f.rewrite('codex')
    await f.rewrite('grok')
    await f.finish(['codex', 'grok'])
    // Grok 在线路 1 上本来就能用，不叫它重开。
    expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual({
      id: f.clock.now, cause: 'payload-too-large', codex: { cli: true, desktop: null, canRestartDesktop: false },
    })
    expect(f.inspectRunning).toHaveBeenCalledWith(['codex'])
    expect(f.payloadRestart).toHaveBeenCalledTimes(1)
  })

  it('says nothing after a switch for a large conversation when Codex was not part of the round', async () => {
    const f = await legacyFixture({
      providers: ['grok'],
      change: { from: 'primary', to: 'direct', reason: 'payload-too-large', at: 1_000_000_000_000 - 60_000 },
    })
    await f.rewrite('grok')
    await f.finish(['grok'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(f.inspectRunning).not.toHaveBeenCalled()
    expect(f.payloadRestart).not.toHaveBeenCalled()
  })

  it('leaves the xm account to followToolRoutes even on the old whole-rewrite path', async () => {
    const f = await legacyFixture({ siteId: 'solov' })
    await f.rewrite('codex')
    await f.finish(['codex'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(f.lastChange).not.toHaveBeenCalled()
  })

  it('leaves the tools one round wrote for that round to announce, while another round finishes in between', async () => {
    const f = await legacyFixture({ providers: ['codex', 'grok'] })
    await f.rewrite('codex')
    // 客户这时点了别的工具的换来源：那一轮只写了 Grok，说不到 Codex。
    await f.finish(['grok'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    await f.rewrite('grok')
    await f.finish(['codex', 'grok'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toEqual({
      id: f.clock.now, codex: { cli: true, desktop: null, canRestartDesktop: false }, grok: 'running',
    })
    expect(f.followed).toHaveBeenCalledTimes(1)
  })

  it('forgets a followed tool once a later write of it is not a route follow', async () => {
    const f = await legacyFixture()
    await f.rewrite('codex')
    // 已经在新线路上，再写一次就不是跟着换线了。
    await f.rewrite('codex')
    await f.finish(['codex'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    expect(f.inspectRunning).not.toHaveBeenCalled()
  })

  it('drops what was written for an account that changed before the round finished', async () => {
    const f = await legacyFixture()
    await f.rewrite('codex')
    f.account.owner = JSON.stringify(['solov-api', 10])
    await f.finish(['codex'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
    // 也不带到下一轮。
    f.account.owner = legacyOwner
    await f.finish(['codex'])
    expect(f.service.readStoredConfig().toolRouteRestartHint).toBeUndefined()
  })
})
