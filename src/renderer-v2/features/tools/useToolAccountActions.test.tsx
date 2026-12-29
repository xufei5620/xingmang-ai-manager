import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountSessionState, AccountSourceSwitchResult, AccountSourceTarget, ProviderConfigSummary, ProviderId } from '../../../../electron/ipc-contract'
import { createLatestRequest } from '../../latest-request'
import { presentOperationFailure } from '../../operation-error'
import type { AppToast, Perform, Toolbox, ToolsApi } from '../app/runtime-context'
import { useFailureActions } from '../app/useFailureActions'
import { brokenConfigLaunchMessages } from './broken-config-launch'
import { ConfigDialog } from './ConfigDialog'
import type { ToolId } from './model'
import { applyManualSourceMarker, manualSourceMarkerKey, type SourceMarkerStorage } from './source-marker'
import { useToolAccountActions } from './useToolAccountActions'
import { useToolLaunch } from './useToolLaunch'

afterEach(() => {
  vi.unstubAllGlobals()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function createMemoryStorage(): SourceMarkerStorage {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) },
    removeItem: (key) => { map.delete(key) },
  }
}

function providerSummary(patch: Partial<ProviderConfigSummary> = {}): ProviderConfigSummary {
  return {
    baseUrl: 'https://xm.solov.cc/v1',
    actualBaseUrl: 'https://xm.solov.cc/v1',
    exists: true,
    model: 'claude-sonnet-5',
    hasApiKey: true,
    apiKeyPreview: 'sk-***',
    matchesRelay: true,
    configurationOwnership: 'account',
    dataDirectory: 'C:\\Users\\alice\\.claude',
    dataDirectoryExists: true,
    files: [],
    updatedAt: null,
    ...patch,
  }
}

function createHarness(options: {
  claudePatch?: Partial<ProviderConfigSummary>
  codexPatch?: Partial<ProviderConfigSummary>
  grokPatch?: Partial<ProviderConfigSummary>
  readGrok?: () => Promise<Partial<ProviderConfigSummary>>
  refresh?: () => Promise<void>
  switchSource?: ToolsApi['switchSource']
  repairHooks?: ToolsApi['repairHooks']
  configureManaged?: ToolsApi['configureManaged']
  official?: ToolsApi['official']
} = {}) {
  const storage = createMemoryStorage()
  vi.stubGlobal('window', { localStorage: storage })
  const baseUrl = 'https://xm.solov.cc/v1'
  applyManualSourceMarker(storage, baseUrl, 'claude', true)
  applyManualSourceMarker(storage, baseUrl, 'codex', true)

  const accountEpoch = createLatestRequest()
  const mounted = { current: true }
  const toasts: Array<{ text: string; tone?: string }> = []
  const settled: ProviderId[] = []
  const ccReminders: boolean[] = []
  const restartOffers: Array<AccountSourceTarget | null> = []
  let refreshCount = 0
  let refreshConfigCount = 0

  const providers = {
    claude: providerSummary(options.claudePatch),
    codex: providerSummary({ model: 'gpt-5.5', ...options.codexPatch }),
    gemini: providerSummary(),
    grok: providerSummary({ model: 'grok-4', ...options.grokPatch }),
  }

  const installed = { installed: true }
  const toolbox = {
    jobs: {},
    snapshot: {
      config: { providers },
      system: { clis: { claude: installed, codex: installed, grok: installed } },
      platform: { codexDesktop: { launch: false } },
      recent: [],
    } as unknown as Toolbox['snapshot'],
    run: async (_key: string, _label: string, work: () => Promise<unknown>) => {
      await work()
      return true
    },
    refresh: async () => { refreshCount += 1; await options.refresh?.() },
    refreshConfig: async () => { refreshConfigCount += 1 },
  } as unknown as Toolbox

  const launch = vi.fn()
  const checkModels = vi.fn(async () => ({ status: 'skipped' }))
  const openToolConfig = vi.fn()
  const perform = vi.fn<Perform>(async () => undefined)
  const toolsApi = {
    readConfig: async () => ({
      workspace: '',
      providers: { ...providers, grok: options.readGrok ? providerSummary({ model: 'grok-4', ...await options.readGrok() }) : providers.grok },
    }),
    launch, checkModels,
    switchSource: options.switchSource ?? (async () => ({
      provider: 'claude',
      target: 'account',
      backupId: 'b0',
      verified: true,
      loginRequired: false,
      message: '已切换为当前账号',
      runningTools: { running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: true },
    })),
    repairHooks: options.repairHooks ?? (async () => ({ backups: [], files: [] })),
    configureManaged: options.configureManaged ?? (async () => ({ configured: ['claude'], skipped: [], failed: [] })),
    official: options.official ?? (async () => ({ provider: 'codex' })),
  } as unknown as ToolsApi

  const toast: AppToast = {
    show: (text: string, tone?: string) => { toasts.push({ text, tone }) },
  } as AppToast

  const session: AccountSessionState = {
    authenticated: true,
    siteId: 'solov',
    account: {
      userId: 7,
      username: 'alice',
      group: 'default',
      role: 1,
      quota: 1000,
      usedQuota: 0,
    },
  }

  let actions!: ReturnType<typeof useToolAccountActions>
  let launches!: ReturnType<typeof useToolLaunch>
  function Probe() {
    actions = useToolAccountActions({
      toolsApi,
      toolbox,
      toast,
      session,
      mounted,
      accountEpoch,
      configTool: null,
      setConfigTool: () => undefined,
      setAuth: () => undefined,
      setCcSwitchReminder: (value) => { ccReminders.push(typeof value === 'function' ? value(false) : value) },
      setSwitchRestartOffer: (value) => { restartOffers.push(typeof value === 'function' ? value(null) : value) },
      settleToolKeyFailure: (provider) => { settled.push(provider) },
    })
    launches = useToolLaunch({
      toolsApi, toolbox, toast, mounted, accountEpoch, perform, openToolConfig, accountBootstrapRef: { current: null },
    } as unknown as Parameters<typeof useToolLaunch>[0])
    return null
  }
  renderToStaticMarkup(createElement(Probe))

  const markerFor = (provider: ProviderId) => {
    const key = manualSourceMarkerKey(baseUrl, provider)
    return key ? storage.getItem(key) : null
  }

  return {
    actions,
    launches, launch, checkModels, openToolConfig, perform,
    accountEpoch,
    mounted,
    toasts,
    settled,
    ccReminders,
    restartOffers,
    markerFor,
    getRefreshCount: () => refreshCount,
    getRefreshConfigCount: () => refreshConfigCount,
  }
}

describe('Grok launch repair', () => {
  it.each(['grokConfig', 'grokModel'] as const)('rechecks %s after a healthy scan and retries the original launch once', async (issue) => {
    const broken = issue === 'grokConfig' ? { configBroken: true } : { grokModelIncomplete: true, model: '' }
    const readGrok = vi.fn<() => Promise<Partial<ProviderConfigSummary>>>()
      .mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(issue === 'grokConfig'
        ? { ...broken, grokLoginMode: 'oidc', hasApiKey: false, actualBaseUrl: '', matchesRelay: false }
        : broken)
      .mockResolvedValue({})
    const official = vi.fn<ToolsApi['official']>().mockResolvedValue({ backups: ['backup'], files: ['config.toml'] })
    const configureManaged = vi.fn<ToolsApi['configureManaged']>().mockResolvedValue({ configured: ['grok'], failed: [] })
    const harness = createHarness({ readGrok, official, configureManaged })
    harness.launches.requestLaunch('grok', 'D:\\work')
    const [, open, tool] = harness.perform.mock.calls[0]
    const message = brokenConfigLaunchMessages[issue]
    await expect(open()).rejects.toThrow(message)
    expect(harness.checkModels).not.toHaveBeenCalled()
    expect(harness.launch).not.toHaveBeenCalled()
    expect(harness.openToolConfig).not.toHaveBeenCalled()

    const retry = vi.fn(open)
    const repairBrokenConfig = vi.fn(async (id: ToolId, resume?: () => void) => {
      if (await harness.actions.repairBrokenToolConfig(id)) await resume?.()
    })
    let failureActions!: ReturnType<typeof useFailureActions>
    function FailureProbe() {
      failureActions = useFailureActions({
        app: {}, operationError: { tool, retry, message }, setOperationError: () => undefined, repairBrokenConfig,
      } as unknown as Parameters<typeof useFailureActions>[0])
      return null
    }
    renderToStaticMarkup(<FailureProbe />)
    expect(presentOperationFailure({ message })?.actions[0].id).toBe('repairConfig')
    failureActions.runOperationAction('repairConfig')
    expect(repairBrokenConfig).toHaveBeenCalledWith('grok', retry)
    await repairBrokenConfig.mock.results[0].value
    expect(official.mock.calls).toEqual(issue === 'grokConfig' ? [['grok', 'repair']] : [])
    expect(configureManaged.mock.calls).toEqual(issue === 'grokModel' ? [['grok', undefined, 'repair']] : [])
    expect(retry).toHaveBeenCalledTimes(1)
    expect(harness.launch.mock.calls).toEqual([['grok', 'D:\\work', 'new']])
  })

  it.each(['unreadable', 'rejected'])('asks to rescan without opening account settings or repairing when the read is %s', async (kind) => {
    const configureManaged = vi.fn<ToolsApi['configureManaged']>().mockResolvedValue({ configured: ['grok'], failed: [] })
    const readGrok = async () => {
      if (kind === 'rejected') throw new Error('读取失败')
      return { configReadFailed: true }
    }
    const harness = createHarness({ grokPatch: { configBroken: true }, readGrok, configureManaged })
    await expect(harness.launches.prepareToolLaunch('grok', () => true)).rejects.toThrow('重新检测')
    expect(harness.openToolConfig).not.toHaveBeenCalled()
    expect(harness.checkModels).not.toHaveBeenCalled()
    await expect(harness.actions.repairBrokenToolConfig('grok')).rejects.toThrow('重新检测')
    expect(configureManaged).not.toHaveBeenCalled()
    expect(harness.getRefreshCount()).toBe(0)
  })

  it('does not overwrite a Grok config fixed while the error dialog was open', async () => {
    const configureManaged = vi.fn<ToolsApi['configureManaged']>().mockResolvedValue({ configured: ['grok'], failed: [] })
    const harness = createHarness({ grokPatch: { configBroken: true }, readGrok: async () => ({}), configureManaged })
    await expect(harness.actions.repairBrokenToolConfig('grok')).resolves.toBe(false)
    expect(configureManaged).not.toHaveBeenCalled()
    expect(harness.getRefreshConfigCount()).toBe(1)
  })

  it('cancels before writing if the account changes while rechecking the config', async () => {
    const pending = deferred<Partial<ProviderConfigSummary>>()
    const configureManaged = vi.fn<ToolsApi['configureManaged']>().mockResolvedValue({ configured: ['grok'], failed: [] })
    const harness = createHarness({ grokPatch: { configBroken: true }, readGrok: () => pending.promise, configureManaged })
    const repair = harness.actions.repairBrokenToolConfig('grok')
    harness.accountEpoch.invalidate()
    pending.resolve({ configBroken: true })
    await expect(repair).resolves.toBe(false)
    expect(configureManaged).not.toHaveBeenCalled()
    expect(harness.toasts).toEqual([])
  })

  it('does not retry after an account change during the final refresh', async () => {
    const harness = createHarness({
      grokPatch: { configBroken: true },
      configureManaged: async () => ({ configured: ['grok'], failed: [] }),
      refresh: async () => { harness.accountEpoch.invalidate() },
    })
    await expect(harness.actions.repairBrokenToolConfig('grok')).resolves.toBe(false)
  })
})

describe('useToolAccountActions account epoch and mount guards', () => {
  it('drops switchToolAccount side effects and errors when the account changes or unmounts mid-flight', async () => {
    const pending = deferred<AccountSourceSwitchResult>()
    const harness = createHarness({
      codexPatch: { ccSwitchLeftover: 'provider' },
      switchSource: () => pending.promise,
    })

    const flight = harness.actions.switchToolAccount('codex', 'account')
    harness.accountEpoch.invalidate()
    pending.resolve({
      provider: 'codex',
      target: 'account',
      backupId: 'b1',
      verified: true,
      loginRequired: false,
      message: 'Codex 已切换为当前账号',
      runningTools: { running: [], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: true },
      askCommandConfirmation: true,
    })

    await expect(flight).resolves.toBeNull()
    expect(harness.markerFor('codex')).toBe('manual')
    expect(harness.settled).toEqual([])
    expect(harness.toasts).toEqual([])
    expect(harness.ccReminders).toEqual([])
    expect(harness.restartOffers).toEqual([])
    expect(harness.getRefreshCount()).toBe(0)

    // Rejections from an aborted previous-account switch must not surface on the new account either.
    const failing = deferred<AccountSourceSwitchResult>()
    const failedHarness = createHarness({ switchSource: () => failing.promise })
    const failedFlight = failedHarness.actions.switchToolAccount('claude', 'account')
    failedHarness.mounted.current = false
    failing.reject(new Error('当前登录已变更'))
    await expect(failedFlight).resolves.toBeNull()
  })

  it('clears the manual marker and announces switchToolAccount when the account stays current', async () => {
    const harness = createHarness()
    const result = await harness.actions.switchToolAccount('claude', 'account')
    expect(result?.verified).toBe(true)
    expect(harness.markerFor('claude')).toBeNull()
    expect(harness.settled).toEqual(['claude'])
    expect(harness.toasts.map((entry) => entry.text)).toContain('已切换为当前账号')
    expect(harness.getRefreshCount()).toBe(1)
  })

  // yoyo 2026-12-13「先退再恢复」：普通方式恢复完提醒一句；转发方式之前已经请客户退出过，不再弹。
  it('reminds about CC Switch after restoring a plain takeover only', async () => {
    const plain = createHarness({ claudePatch: { ccSwitchLeftover: 'provider' } })
    await plain.actions.switchToolAccount('claude', 'account')
    expect(plain.ccReminders).toEqual([true])

    const quitFirst = createHarness({ claudePatch: { ccSwitchLeftover: 'provider' } })
    await quitFirst.actions.switchToolAccount('claude', 'account', { afterCcSwitchExit: true })
    expect(quitFirst.ccReminders).toEqual([])

    const forwarded = createHarness({ claudePatch: { ccSwitchLeftover: 'proxy' } })
    await forwarded.actions.switchToolAccount('claude', 'account')
    expect(forwarded.ccReminders).toEqual([])

    const official = createHarness({ claudePatch: { ccSwitchLeftover: 'provider' } })
    await official.actions.switchToolAccount('claude', 'official')
    expect(official.ccReminders).toEqual([])
  })

  it('suppresses repairToolHooks toast and refresh after an account change or unmount', async () => {
    const pending = deferred<Awaited<ReturnType<ToolsApi['repairHooks']>>>()
    const harness = createHarness({ repairHooks: () => pending.promise })

    const flight = harness.actions.repairToolHooks('claude')
    harness.accountEpoch.invalidate()
    pending.resolve({ backups: [], files: [] })
    await flight

    expect(harness.toasts).toEqual([])
    expect(harness.getRefreshConfigCount()).toBe(0)
  })

  it.each(['oidc', null])('repairs only Grok using the original source (%s)', async (grokLoginMode) => {
    const official = vi.fn<ToolsApi['official']>().mockResolvedValue({ backups: ['backup'], files: ['config.toml'] })
    const configureManaged = vi.fn<ToolsApi['configureManaged']>().mockResolvedValue({ configured: ['grok'], failed: [] })
    const harness = createHarness({
      grokPatch: { configBroken: true, grokLoginMode, hasApiKey: false, actualBaseUrl: '', matchesRelay: false, configurationOwnership: 'missing' },
      official, configureManaged,
    })
    await expect(harness.actions.repairBrokenToolConfig('grok')).resolves.toBe(true)
    expect(official.mock.calls).toEqual(grokLoginMode ? [['grok', 'repair']] : [])
    expect(configureManaged.mock.calls).toEqual(grokLoginMode ? [] : [['grok', 'grok-4', 'repair']])
    expect(harness.settled).toEqual(['grok'])
    expect(harness.getRefreshCount()).toBe(1)
  })

  it('keeps the Grok login selected in the repair dialog even without an email address', () => {
    const blank = providerSummary({ hasApiKey: false, actualBaseUrl: '', matchesRelay: false, configurationOwnership: 'missing' })
    const grok = { ...blank, configBroken: true, grokLoginMode: 'api_key' }
    const noop = () => undefined
    const markup = renderToStaticMarkup(<ConfigDialog tool="grok" signedIn={false} api={{} as ToolsApi}
      config={{ workspace: '', providers: { claude: blank, codex: blank, gemini: blank, grok } }}
      onClose={noop} onRepair={noop} onRefresh={async () => undefined} onSaved={noop} onLogin={noop} onKeys={noop} onHelp={noop} />)
    expect(markup).toContain('data-testid="tool-broken-config-note"')
    expect(markup).toContain('data-testid="tool-repair-config"')
    expect(markup).not.toContain('data-testid="tool-foreign-key-note"')
    expect(markup).toMatch(/aria-checked="true"[^>]*data-testid="tool-source-official"/)
    expect(markup).toContain('已登录')
    expect(markup).not.toContain('尚未登录')
  })

  it('does not fall back to a managed key after a failed Grok backup', async () => {
    const official = vi.fn<ToolsApi['official']>().mockRejectedValue(new Error('备份失败'))
    const configureManaged = vi.fn<ToolsApi['configureManaged']>()
    const harness = createHarness({
      grokPatch: { configBroken: true, grokLoginMode: 'oidc', hasApiKey: false, actualBaseUrl: '', matchesRelay: false, configurationOwnership: 'missing' },
      official, configureManaged,
    })
    await expect(harness.actions.repairBrokenToolConfig('grok')).rejects.toThrow('备份失败')
    expect(official.mock.calls).toEqual([['grok', 'repair']])
    expect(configureManaged).not.toHaveBeenCalled()
    expect(harness.settled).toEqual([])
    expect(harness.toasts).toEqual([])
  })

  it('returns false from repairBrokenToolConfig and preserves markers when the account changes mid-flight', async () => {
    const pending = deferred<{ configured: ProviderId[]; skipped: ProviderId[]; failed: Array<{ provider: ProviderId; message: string }> }>()
    const harness = createHarness({
      claudePatch: { configBroken: true },
      configureManaged: () => pending.promise,
    })

    const flight = harness.actions.repairBrokenToolConfig('claude')
    harness.accountEpoch.invalidate()
    pending.resolve({ configured: ['claude'], skipped: [], failed: [] })

    await expect(flight).resolves.toBe(false)
    expect(harness.markerFor('claude')).toBe('manual')
    expect(harness.settled).toEqual([])
    expect(harness.toasts).toEqual([])
    expect(harness.getRefreshCount()).toBe(0)

    const sameAccountHarness = createHarness({ claudePatch: { configBroken: true } })
    await expect(sameAccountHarness.actions.repairBrokenToolConfig('claude')).resolves.toBe(true)
    expect(sameAccountHarness.markerFor('claude')).toBeNull()
    expect(sameAccountHarness.settled).toEqual(['claude'])
    expect(sameAccountHarness.getRefreshCount()).toBe(1)
  })
})
