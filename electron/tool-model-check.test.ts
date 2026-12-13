import { describe, expect, it, vi } from 'vitest'
import { createToolModelChecker, hasModelPicker, modelOffered, type ToolModelCheckDependencies, type ToolModelCheckTarget } from './tool-model-check'
import type { ProviderId } from './catalog'

const hour = 60 * 60 * 1000

function setup(overrides: Partial<ToolModelCheckDependencies> = {}, targets: Partial<Record<ProviderId, ToolModelCheckTarget | null>> = {}) {
  let now = 1_000_000
  const deps = {
    now: () => now,
    target: vi.fn((provider: ProviderId) => provider in targets
      ? targets[provider] ?? null
      : { apiKey: 'sk-fixture', model: 'claude-opus-5', identity: `site:1:key:${provider}` }),
    listModels: vi.fn(async () => ['claude-opus-5', 'claude-sonnet-5', 'gpt-6-astra']),
    pickerOutdated: vi.fn(() => false),
    refreshPicker: vi.fn(async () => undefined),
    replaceModel: vi.fn(async () => undefined),
    log: vi.fn(),
    ...overrides,
  }
  return { deps, checker: createToolModelChecker(deps), advance: (ms: number) => { now += ms } }
}

describe('tool model check', () => {
  it('skips tools that are not on a current-account config without asking the server', async () => {
    const { deps, checker } = setup({}, { claude: null })
    await expect(checker.check('claude')).resolves.toEqual({ status: 'skipped' })
    expect(deps.listModels).not.toHaveBeenCalled()
  })

  it('checks at most once a day for the same config', async () => {
    const { deps, checker, advance } = setup()
    await expect(checker.check('claude')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
    advance(23 * hour)
    await expect(checker.check('claude')).resolves.toEqual({ status: 'skipped' })
    advance(2 * hour)
    await checker.check('claude')
    expect(deps.listModels).toHaveBeenCalledTimes(2)
  })

  it('checks again right away once the account, key or model behind the tool changes', async () => {
    const target = { apiKey: 'sk-fixture', model: 'claude-opus-5', identity: 'site:1:key:claude-opus-5' }
    const { deps, checker } = setup({}, { claude: target })
    await checker.check('claude')
    target.identity = 'site:2:key:claude-opus-5'
    await checker.check('claude')
    expect(deps.listModels).toHaveBeenCalledTimes(2)
  })

  it('offers the default replacement when the configured model is gone, and does not change anything itself', async () => {
    const { deps, checker } = setup({ listModels: vi.fn(async () => ['gpt-6-astra', 'gpt-6-sol']) }, { codex: { apiKey: 'sk-fixture', model: 'gpt-5-retired', identity: 'x' } })
    const result = await checker.check('codex')
    expect(result.status).toBe('unavailable')
    if (result.status !== 'unavailable') return
    expect(result.model).toBe('gpt-5-retired')
    expect(['gpt-6-astra', 'gpt-6-sol']).toContain(result.replacement)
    expect(deps.refreshPicker).not.toHaveBeenCalled()
  })

  it('never blocks opening when the model list cannot be read, and retries an hour later instead of every open', async () => {
    const { deps, checker, advance } = setup({ listModels: vi.fn(async () => { throw new Error('offline') }) })
    await expect(checker.check('claude')).resolves.toEqual({ status: 'skipped' })
    await checker.check('claude')
    expect(deps.listModels).toHaveBeenCalledTimes(1)
    advance(hour + 1)
    await checker.check('claude')
    expect(deps.listModels).toHaveBeenCalledTimes(2)
    expect(deps.log).toHaveBeenCalledWith('warn', 'tool-models.check-failed', expect.any(String), expect.objectContaining({ provider: 'claude' }))
  })

  it('gives up waiting on a slow model list so the tool still opens', async () => {
    vi.useFakeTimers()
    try {
      const { checker } = setup({ listModels: vi.fn(() => new Promise<string[]>(() => undefined)), listTimeoutMs: 50 })
      const pending = checker.check('claude')
      await vi.advanceTimersByTimeAsync(60)
      await expect(pending).resolves.toEqual({ status: 'skipped' })
    } finally { vi.useRealTimers() }
  })

  it('does not tell the user to switch models when the list comes back empty', async () => {
    const { checker } = setup({ listModels: vi.fn(async () => []) })
    await expect(checker.check('claude')).resolves.toEqual({ status: 'skipped' })
  })

  it('quietly refreshes the Claude Code model menu when it no longer matches the account', async () => {
    const { deps, checker } = setup({ pickerOutdated: vi.fn(() => true) })
    await expect(checker.check('claude')).resolves.toEqual({ status: 'ok', pickerRefreshed: true })
    expect(deps.pickerOutdated).toHaveBeenCalledWith('claude', ['claude-opus-5', 'claude-sonnet-5', 'gpt-6-astra'], 'claude-opus-5')
    expect(deps.refreshPicker).toHaveBeenCalledWith('claude', 'claude-opus-5', expect.any(Function))
  })

  it('refreshes the Codex model catalog the same way, waiting for the version probe behind it', async () => {
    const codex = { apiKey: 'sk-fixture', model: 'gpt-6-astra', identity: 'site:1:key:codex' }
    const { deps, checker } = setup({ pickerOutdated: vi.fn(async () => true) }, { codex })
    await expect(checker.check('codex')).resolves.toEqual({ status: 'ok', pickerRefreshed: true })
    expect(deps.refreshPicker).toHaveBeenCalledWith('codex', 'gpt-6-astra', expect.any(Function))
    expect(deps.log).toHaveBeenCalledWith('info', 'tool-models.picker-refreshed', expect.stringContaining('Codex'), expect.objectContaining({ provider: 'codex' }))
  })

  it('only Claude Code and Codex have a menu to refresh', async () => {
    const { deps, checker } = setup({ pickerOutdated: vi.fn(() => true) }, { grok: { apiKey: 'sk', model: 'claude-opus-5', identity: 'g' } })
    await expect(checker.check('grok')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
    expect(deps.pickerOutdated).not.toHaveBeenCalled()
    expect(['claude', 'codex', 'gemini', 'grok'].filter((provider) => hasModelPicker(provider as ProviderId))).toEqual(['claude', 'codex'])
  })

  it('still opens when the menu cannot be read or rewritten', async () => {
    const unreadable = setup({ pickerOutdated: vi.fn(() => { throw new Error('bad json') }) })
    await expect(unreadable.checker.check('claude')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
    const unwritable = setup({ pickerOutdated: vi.fn(() => true), refreshPicker: vi.fn(async () => { throw new Error('locked') }) })
    await expect(unwritable.checker.check('claude')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
    const probeFailed = setup({ pickerOutdated: vi.fn(async () => { throw new Error('codex --version failed') }) })
    await expect(probeFailed.checker.check('codex')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
    expect(probeFailed.deps.log).toHaveBeenCalledWith('warn', 'tool-models.picker-read-failed', expect.stringContaining('Codex'), expect.objectContaining({ provider: 'codex' }))
  })

  it('drops a result that comes back after the account switched, even when the new account offers the same model', async () => {
    let finish!: (models: string[]) => void
    const target = { apiKey: 'sk-account-a', model: 'claude-opus-5', identity: 'site:A:key-a:claude-opus-5' }
    const { deps, checker } = setup({ listModels: vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve })), pickerOutdated: vi.fn(() => true) }, { claude: target })
    const pending = checker.check('claude')
    await Promise.resolve()
    target.apiKey = 'sk-account-b'
    target.identity = 'site:B:key-b:claude-opus-5'
    finish(['claude-opus-5'])
    await expect(pending).resolves.toEqual({ status: 'skipped' })
    expect(deps.refreshPicker).not.toHaveBeenCalled()
    expect(deps.log).toHaveBeenCalledWith('info', 'tool-models.account-changed', expect.any(String), { provider: 'claude' })
  })

  it('does not ask the new account to swap models because of the old account\'s list', async () => {
    let finish!: (models: string[]) => void
    const target = { apiKey: 'sk-account-a', model: 'gpt-5-retired', identity: 'A' }
    const { checker } = setup({ listModels: vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve })) }, { codex: target })
    const pending = checker.check('codex')
    await Promise.resolve()
    target.identity = 'B'
    finish(['gpt-6-astra'])
    await expect(pending).resolves.toEqual({ status: 'skipped' })
  })

  it('hands the menu writer a guard that fails once the account has moved on', async () => {
    const target = { apiKey: 'sk-account-a', model: 'claude-opus-5', identity: 'A' }
    let guard!: () => void
    const { checker } = setup({ pickerOutdated: vi.fn(() => true), refreshPicker: vi.fn(async (_provider: string, _model: string, assertCurrent: () => void) => { guard = assertCurrent }) }, { claude: target })
    await checker.check('claude')
    expect(() => guard()).not.toThrow()
    target.identity = 'B'
    expect(() => guard()).toThrow('账号已变化')
  })

  it('keeps the guard on who owns the config, not on whether it may still be touched, once identity is given', async () => {
    const config = { apiKey: 'sk-account-a', model: 'claude-opus-5', identity: 'A' }
    const eligible = { current: true as boolean }
    let guard!: () => void
    const { checker } = setup({
      target: vi.fn(() => eligible.current ? config : null),
      identity: vi.fn(() => config.identity),
      pickerOutdated: vi.fn(() => true),
      refreshPicker: vi.fn(async (_provider: string, _model: string, assertCurrent: () => void) => { guard = assertCurrent }),
    })
    await checker.check('claude')
    // 写入那一步自己把来源记录改掉了：这不算换了人。
    eligible.current = false
    expect(() => guard()).not.toThrow()
    config.identity = 'B'
    expect(() => guard()).toThrow('账号已变化')
  })

  it('still drops the result before writing when the config stopped being the account\'s own during the fetch', async () => {
    let finish!: (models: string[]) => void
    const config = { apiKey: 'sk-account-a', model: 'claude-opus-5', identity: 'A' }
    const eligible = { current: true as boolean }
    const { deps, checker } = setup({
      target: vi.fn(() => eligible.current ? config : null),
      identity: vi.fn(() => config.identity),
      listModels: vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve })),
      pickerOutdated: vi.fn(() => true),
    })
    const pending = checker.check('claude')
    await Promise.resolve()
    // 同一把 Key 被用户手动保存了一遍：人没换，但已经不是本软件替账号写的配置。
    eligible.current = false
    finish(['claude-opus-5'])
    await expect(pending).resolves.toEqual({ status: 'skipped' })
    expect(deps.refreshPicker).not.toHaveBeenCalled()
  })

  it('checks a tool again on the next launch once its day\'s result is forgotten', async () => {
    const { deps, checker } = setup()
    await checker.check('codex')
    await checker.check('claude')
    await expect(checker.check('codex')).resolves.toEqual({ status: 'skipped' })
    checker.forget('codex')
    await expect(checker.check('codex')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
    await expect(checker.check('claude')).resolves.toEqual({ status: 'skipped' })
    expect(deps.listModels).toHaveBeenCalledTimes(3)
  })

  it('syncs a menu at startup without asking the user anything or using up the day\'s check', async () => {
    const codex = { apiKey: 'sk-fixture', model: 'gpt-6-astra', identity: 'site:1:key:codex' }
    const { deps, checker } = setup({ pickerOutdated: vi.fn(async () => true) }, { codex })
    await expect(checker.syncPicker('codex')).resolves.toBe(true)
    expect(deps.refreshPicker).toHaveBeenCalledWith('codex', 'gpt-6-astra', expect.any(Function))
    // 开机那次不算当天的核对：随后打开 Codex 照样核一遍，默认模型下架了还能问到。
    await expect(checker.check('codex')).resolves.toEqual({ status: 'ok', pickerRefreshed: true })
    expect(deps.listModels).toHaveBeenCalledTimes(2)
  })

  it('runs the startup hook just before rewriting the menu, and skips the rewrite when that hook fails', async () => {
    const codex = { apiKey: 'sk-fixture', model: 'gpt-6-astra', identity: 'site:1:key:codex' }
    const order: string[] = []
    const backedUp = setup({
      pickerOutdated: vi.fn(async () => true),
      refreshPicker: vi.fn(async () => { order.push('refresh') }),
    }, { codex })
    await expect(backedUp.checker.syncPicker('codex', { beforeRefresh: () => { order.push('backup') } })).resolves.toBe(true)
    expect(order).toEqual(['backup', 'refresh'])

    const current = setup({}, { codex })
    const unused = vi.fn()
    await expect(current.checker.syncPicker('codex', { beforeRefresh: unused })).resolves.toBe(false)
    expect(unused).not.toHaveBeenCalled()

    const failed = setup({ pickerOutdated: vi.fn(async () => true) }, { codex })
    await expect(failed.checker.syncPicker('codex', { beforeRefresh: () => { throw new Error('备份失败') } })).resolves.toBe(false)
    expect(failed.deps.refreshPicker).not.toHaveBeenCalled()
    expect(failed.deps.log).toHaveBeenCalledWith('warn', 'tool-models.picker-refresh-failed', expect.any(String), { provider: 'codex', reason: '备份失败' })
  })

  it('leaves the menu alone at startup when the menu is current, the tool has none, or the model is gone', async () => {
    const current = setup()
    await expect(current.checker.syncPicker('codex')).resolves.toBe(false)
    expect(current.deps.refreshPicker).not.toHaveBeenCalled()

    const noMenu = setup({ pickerOutdated: vi.fn(() => true) })
    await expect(noMenu.checker.syncPicker('gemini')).resolves.toBe(false)
    expect(noMenu.deps.listModels).not.toHaveBeenCalled()

    const gone = setup({ pickerOutdated: vi.fn(() => true), listModels: vi.fn(async () => ['gpt-6-sol']) }, { codex: { apiKey: 'sk', model: 'gpt-5-retired', identity: 'x' } })
    await expect(gone.checker.syncPicker('codex')).resolves.toBe(false)
    expect(gone.deps.pickerOutdated).not.toHaveBeenCalled()

    const offline = setup({ pickerOutdated: vi.fn(() => true), listModels: vi.fn(async () => { throw new Error('offline') }) })
    await expect(offline.checker.syncPicker('codex')).resolves.toBe(false)
    expect(offline.deps.log).toHaveBeenCalledWith('warn', 'tool-models.sync-failed', expect.any(String), expect.objectContaining({ provider: 'codex' }))
  })

  it('drops a startup sync whose account switched while the model list was loading', async () => {
    let finish!: (models: string[]) => void
    const target = { apiKey: 'sk-account-a', model: 'gpt-6-astra', identity: 'A' }
    const { deps, checker } = setup({ listModels: vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve })), pickerOutdated: vi.fn(() => true) }, { codex: target })
    const pending = checker.syncPicker('codex')
    await Promise.resolve()
    target.identity = 'B'
    finish(['gpt-6-astra'])
    await expect(pending).resolves.toBe(false)
    expect(deps.refreshPicker).not.toHaveBeenCalled()
    expect(deps.log).toHaveBeenCalledWith('info', 'tool-models.account-changed', expect.any(String), { provider: 'codex' })
  })

  describe('retired default model', () => {
    const listed = ['codex-auto-review', 'gpt-6-astra', 'gpt-6.1-sol']

    it('swaps a retired Codex model for the current default at startup, backing up first', async () => {
      const codex = { apiKey: 'sk-fixture', model: 'gpt-5.5', identity: 'site:1:key:gpt-5.5' }
      const order: string[] = []
      const { deps, checker } = setup({
        listModels: vi.fn(async () => listed),
        replaceModel: vi.fn(async () => { order.push('write') }),
      }, { codex })
      await expect(checker.syncPicker('codex', { beforeRefresh: () => { order.push('backup') } })).resolves.toBe(true)
      expect(order).toEqual(['backup', 'write'])
      expect(deps.replaceModel).toHaveBeenCalledWith('codex', 'gpt-5.5', 'gpt-6-astra', expect.any(Function))
      // 只改型号那几处，不再走整份合并的那道写入（#1154 第 4 条）。
      expect(deps.refreshPicker).not.toHaveBeenCalled()
      expect(deps.log).toHaveBeenCalledWith('info', 'tool-models.retired-replaced', expect.stringContaining('Codex'), { provider: 'codex', model: 'gpt-5.5', replacement: 'gpt-6-astra' })
    })

    it('falls back to a model the account can use when it has no current default either', async () => {
      const codex = { apiKey: 'sk-fixture', model: 'gpt-5.5', identity: 'x' }
      const { deps, checker } = setup({ listModels: vi.fn(async () => ['codex-auto-review', 'gpt-6.1-sol']) }, { codex })
      await expect(checker.syncPicker('codex')).resolves.toBe(true)
      expect(deps.replaceModel).toHaveBeenCalledWith('codex', 'gpt-5.5', 'gpt-6.1-sol', expect.any(Function))
    })

    it('keeps a retired model the account still lists, and leaves other missing models to the question before a launch', async () => {
      const stillListed = setup({ listModels: vi.fn(async () => ['gpt-5.5', ...listed]) }, { codex: { apiKey: 'sk', model: 'gpt-5.5', identity: 'x' } })
      await expect(stillListed.checker.syncPicker('codex')).resolves.toBe(false)
      expect(stillListed.deps.replaceModel).not.toHaveBeenCalled()

      const notRetired = setup({ listModels: vi.fn(async () => listed) }, { codex: { apiKey: 'sk', model: 'gpt-5.6-sol', identity: 'x' } })
      await expect(notRetired.checker.syncPicker('codex')).resolves.toBe(false)
      expect(notRetired.deps.replaceModel).not.toHaveBeenCalled()

      const nothingToUse = setup({ listModels: vi.fn(async () => ['codex-auto-review']) }, { codex: { apiKey: 'sk', model: 'gpt-5.5', identity: 'x' } })
      await expect(nothingToUse.checker.syncPicker('codex')).resolves.toBe(false)
      expect(nothingToUse.deps.replaceModel).not.toHaveBeenCalled()
    })

    it('still only asks before a launch, without changing anything itself', async () => {
      const { deps, checker } = setup({ listModels: vi.fn(async () => listed) }, { codex: { apiKey: 'sk', model: 'gpt-5.5', identity: 'x' } })
      await expect(checker.check('codex')).resolves.toEqual({ status: 'unavailable', model: 'gpt-5.5', replacement: 'gpt-6-astra' })
      expect(deps.replaceModel).not.toHaveBeenCalled()
    })

    it('does not swap when the backup fails or the account switched while the list was loading', async () => {
      const failed = setup({ listModels: vi.fn(async () => listed) }, { codex: { apiKey: 'sk', model: 'gpt-5.5', identity: 'x' } })
      await expect(failed.checker.syncPicker('codex', { beforeRefresh: () => { throw new Error('备份失败') } })).resolves.toBe(false)
      expect(failed.deps.replaceModel).not.toHaveBeenCalled()
      expect(failed.deps.log).toHaveBeenCalledWith('warn', 'tool-models.retired-replace-failed', expect.any(String), { provider: 'codex', model: 'gpt-5.5', replacement: 'gpt-6-astra', reason: '备份失败' })

      let finish!: (models: string[]) => void
      const target = { apiKey: 'sk-account-a', model: 'gpt-5.5', identity: 'A' }
      const switched = setup({ listModels: vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve })) }, { codex: target })
      const pending = switched.checker.syncPicker('codex')
      await Promise.resolve()
      target.identity = 'B'
      finish(listed)
      await expect(pending).resolves.toBe(false)
      expect(switched.deps.replaceModel).not.toHaveBeenCalled()
    })

    it('hands the writer a guard that holds through its own write but fails once the account has moved on', async () => {
      const config = { apiKey: 'sk-account-a', model: 'gpt-5.5', identity: 'A:gpt-5.5' }
      let guard!: () => void
      const { checker } = setup({
        listModels: vi.fn(async () => listed),
        identity: vi.fn(() => config.identity),
        replaceModel: vi.fn(async (_provider: string, _from: string, _to: string, assertCurrent: () => void) => { guard = assertCurrent }),
      }, { codex: config })
      await checker.syncPicker('codex')
      expect(() => guard()).not.toThrow()
      config.identity = 'B:gpt-5.5'
      expect(() => guard()).toThrow('账号已变化')
      // 写完以后配置里已经是换上去的那个：这一下不算换了人。
      config.model = 'gpt-6-astra'
      config.identity = 'A:gpt-6-astra'
      expect(() => guard()).not.toThrow()
    })
  })

  it('accepts the Gemini -high spelling the config writer adds', () => {
    expect(modelOffered('gemini', 'gemini-3.8-flash-high', ['gemini-3.8-flash'])).toBe(true)
    expect(modelOffered('claude', 'claude-opus-5-high', ['claude-opus-5'])).toBe(false)
  })

  describe('newer default model', () => {
    function upgradeSetup(offered: string[] = [], mark = vi.fn(async (provider: ProviderId, model: string) => { offered.push(`${provider}:${model}`) })) {
      return setup({
        listModels: vi.fn(async () => ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5']),
        upgradeOffered: (provider, model) => offered.includes(`${provider}:${model}`),
        markUpgradeOffered: mark,
      })
    }

    it('asks once when the config still holds the previous default and the account offers the new one', async () => {
      const offered: string[] = []
      const { deps, checker, advance } = upgradeSetup(offered)
      await expect(checker.check('claude')).resolves.toEqual({ status: 'upgrade', model: 'claude-opus-5', replacement: 'claude-opus-5-5' })
      expect(offered).toEqual(['claude:claude-opus-5-5'])
      expect(deps.refreshPicker).not.toHaveBeenCalled()
      advance(25 * hour)
      await expect(checker.check('claude')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
    })

    it('does not ask when the account has no newer model or the model was chosen by the user', async () => {
      const { checker } = setup({
        upgradeOffered: () => false,
        markUpgradeOffered: vi.fn(async () => undefined),
      })
      await expect(checker.check('claude')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
      const { checker: sonnet } = setup({
        listModels: vi.fn(async () => ['claude-opus-5-5', 'claude-sonnet-5']),
        upgradeOffered: () => false,
        markUpgradeOffered: vi.fn(async () => undefined),
      }, { claude: { apiKey: 'sk-fixture', model: 'claude-sonnet-5', identity: 'x' } })
      await expect(sonnet.check('claude')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
    })

    it('stays quiet when it cannot remember having asked, so it never nags on every open', async () => {
      const { deps, checker } = upgradeSetup([], vi.fn(async () => { throw new Error('disk full') }))
      await expect(checker.check('claude')).resolves.toEqual({ status: 'ok', pickerRefreshed: false })
      expect(deps.log).toHaveBeenCalledWith('warn', 'tool-models.upgrade-mark-failed', expect.any(String), expect.objectContaining({ provider: 'claude' }))
    })

    it('does not offer the new model to an account that took over while the answer was being recorded', async () => {
      const target = { apiKey: 'sk-fixture', model: 'claude-opus-5', identity: 'site:1' }
      const { checker } = setup({
        listModels: vi.fn(async () => ['claude-opus-5', 'claude-opus-5-5']),
        upgradeOffered: () => false,
        markUpgradeOffered: vi.fn(async () => { target.identity = 'site:2' }),
      }, { claude: target })
      await expect(checker.check('claude')).resolves.toEqual({ status: 'skipped' })
    })
  })

  describe('published model table', () => {
    it('suggests the published default when the configured model is gone, and offers it to configs on a previous default', async () => {
      const gone = setup({
        listModels: vi.fn(async () => ['gpt-6-astra', 'gpt-7']),
        modelHints: vi.fn(async () => ({ codex: { default: 'gpt-7' } })),
      }, { codex: { apiKey: 'sk', model: 'gpt-5-retired', identity: 'x' } })
      await expect(gone.checker.check('codex')).resolves.toEqual({ status: 'unavailable', model: 'gpt-5-retired', replacement: 'gpt-7' })

      const previous = setup({
        listModels: vi.fn(async () => ['gpt-6.3-astra', 'gpt-7']),
        modelHints: vi.fn(async () => ({ codex: { default: 'gpt-7' } })),
        upgradeOffered: () => false,
        markUpgradeOffered: vi.fn(async () => undefined),
      }, { codex: { apiKey: 'sk', model: 'gpt-6.3-astra', identity: 'x' } })
      await expect(previous.checker.check('codex')).resolves.toEqual({ status: 'upgrade', model: 'gpt-6.3-astra', replacement: 'gpt-7' })
    })

    it('does not ask a Codex config on GPT-6 Astra to move to GPT-6.3 Astra', async () => {
      const markUpgradeOffered = vi.fn(async () => undefined)
      const { checker } = setup({
        listModels: vi.fn(async () => ['gpt-6-astra', 'gpt-6.3-astra']),
        upgradeOffered: () => false,
        markUpgradeOffered,
      }, { codex: { apiKey: 'sk', model: 'gpt-6-astra', identity: 'x' } })
      await expect(checker.check('codex')).resolves.toMatchObject({ status: 'ok' })
      expect(markUpgradeOffered).not.toHaveBeenCalled()
    })

    it('falls back to the bundled table when the published one cannot be read', async () => {
      const { checker } = setup({
        listModels: vi.fn(async () => ['gpt-6-astra', 'gpt-7']),
        modelHints: vi.fn(async () => { throw new Error('offline') }),
      }, { codex: { apiKey: 'sk', model: 'gpt-5-retired', identity: 'x' } })
      await expect(checker.check('codex')).resolves.toEqual({ status: 'unavailable', model: 'gpt-5-retired', replacement: 'gpt-6-astra' })
    })

    it('does not hold a launch for long on a slow published table, and suggests from the bundled one instead', async () => {
      vi.useFakeTimers()
      try {
        const { checker } = setup({
          listModels: vi.fn(async () => ['gpt-6-astra', 'gpt-7']),
          modelHints: vi.fn(() => new Promise<never>(() => undefined)),
        }, { codex: { apiKey: 'sk', model: 'gpt-5-retired', identity: 'x' } })
        const pending = checker.check('codex')
        await vi.advanceTimersByTimeAsync(1_000)
        await expect(pending).resolves.toEqual({ status: 'unavailable', model: 'gpt-5-retired', replacement: 'gpt-6-astra' })
      } finally {
        vi.useRealTimers()
      }
    })

    it('swaps a model the published table retires at startup, through the same backed-up write', async () => {
      const order: string[] = []
      const { deps, checker } = setup({
        listModels: vi.fn(async () => ['gpt-6-astra', 'gpt-7']),
        modelHints: vi.fn(async () => ({ codex: { default: 'gpt-7', retired: ['gpt-6-luna'] } })),
        replaceModel: vi.fn(async () => { order.push('write') }),
      }, { codex: { apiKey: 'sk', model: 'gpt-6-luna', identity: 'x' } })
      await expect(checker.syncPicker('codex', { beforeRefresh: () => { order.push('backup') } })).resolves.toBe(true)
      expect(order).toEqual(['backup', 'write'])
      expect(deps.replaceModel).toHaveBeenCalledWith('codex', 'gpt-6-luna', 'gpt-7', expect.any(Function))
    })

    it('swaps a retired Claude Code or Grok model at startup without touching a menu', async () => {
      const order: string[] = []
      const { deps, checker } = setup({
        listModels: vi.fn(async () => ['grok-4.7', 'grok-code-fast']),
        modelHints: vi.fn(async () => ({ grok: { default: 'grok-4.7', retired: ['grok-4.6'] } })),
        replaceModel: vi.fn(async () => { order.push('write') }),
      }, { grok: { apiKey: 'sk', model: 'grok-4.6', identity: 'x' } })
      await expect(checker.replaceRetired('grok', { beforeReplace: () => { order.push('backup') } })).resolves.toBe(true)
      expect(order).toEqual(['backup', 'write'])
      expect(deps.replaceModel).toHaveBeenCalledWith('grok', 'grok-4.6', 'grok-4.7', expect.any(Function))
      expect(deps.pickerOutdated).not.toHaveBeenCalled()
      expect(deps.log).toHaveBeenCalledWith('info', 'tool-models.retired-replaced', expect.stringContaining('Grok'), { provider: 'grok', model: 'grok-4.6', replacement: 'grok-4.7' })
    })

    it('waits for an async pre-write check at startup and does not write when it refuses', async () => {
      const order: string[] = []
      function retiredGrok() {
        return setup({
          listModels: vi.fn(async () => ['grok-4.7']),
          modelHints: vi.fn(async () => ({ grok: { default: 'grok-4.7', retired: ['grok-4.6'] } })),
          replaceModel: vi.fn(async () => { order.push('write') }),
        }, { grok: { apiKey: 'sk', model: 'grok-4.6', identity: 'x' } })
      }
      async function closed(): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push('checked')
      }
      await expect(retiredGrok().checker.replaceRetired('grok', { beforeReplace: closed })).resolves.toBe(true)
      expect(order).toEqual(['checked', 'write'])

      const open = retiredGrok()
      await expect(open.checker.replaceRetired('grok', { beforeReplace: async () => { throw new Error('工具可能正在运行，本次暂不更换') } })).resolves.toBe(false)
      expect(open.deps.replaceModel).not.toHaveBeenCalled()
      expect(open.deps.log).toHaveBeenCalledWith('warn', 'tool-models.retired-replace-failed', expect.any(String), expect.objectContaining({ provider: 'grok', reason: '工具可能正在运行，本次暂不更换' }))
    })

    it('leaves a model alone at startup unless it is retired and the account no longer lists it', async () => {
      const notRetired = setup({ modelHints: vi.fn(async () => null) }, { claude: { apiKey: 'sk', model: 'claude-opus-5', identity: 'x' } })
      await expect(notRetired.checker.replaceRetired('claude')).resolves.toBe(false)
      expect(notRetired.deps.listModels).not.toHaveBeenCalled()

      const stillListed = setup({
        listModels: vi.fn(async () => ['claude-opus-5', 'claude-opus-5-5']),
        modelHints: vi.fn(async () => ({ claude: { retired: ['claude-opus-5'] } })),
      }, { claude: { apiKey: 'sk', model: 'claude-opus-5', identity: 'x' } })
      await expect(stillListed.checker.replaceRetired('claude')).resolves.toBe(false)
      expect(stillListed.deps.replaceModel).not.toHaveBeenCalled()

      const offline = setup({
        listModels: vi.fn(async () => { throw new Error('offline') }),
        modelHints: vi.fn(async () => ({ claude: { retired: ['claude-opus-5'] } })),
      }, { claude: { apiKey: 'sk', model: 'claude-opus-5', identity: 'x' } })
      await expect(offline.checker.replaceRetired('claude')).resolves.toBe(false)
      expect(offline.deps.replaceModel).not.toHaveBeenCalled()
      expect(offline.deps.log).toHaveBeenCalledWith('warn', 'tool-models.retired-check-failed', expect.any(String), { provider: 'claude', reason: 'offline' })

      const notOurs = setup({ modelHints: vi.fn(async () => ({ claude: { retired: ['claude-opus-5'] } })) }, { claude: null })
      await expect(notOurs.checker.replaceRetired('claude')).resolves.toBe(false)
      expect(notOurs.deps.listModels).not.toHaveBeenCalled()
    })

    // #1154：开机那轮是不问客户直接写，挑不出同系列的就不写，打开前那一问再按 Opus > Sonnet > Haiku 劝。
    it('does not silently move a retired Claude Code model to another family, and suggests the strongest one before a launch', async () => {
      const { deps, checker } = setup({
        listModels: vi.fn(async () => ['claude-haiku-4-5', 'claude-sonnet-5']),
        modelHints: vi.fn(async () => ({ claude: { retired: ['claude-opus-5'] } })),
      }, { claude: { apiKey: 'sk', model: 'claude-opus-5', identity: 'x' } })
      const beforeReplace = vi.fn()
      await expect(checker.replaceRetired('claude', { beforeReplace })).resolves.toBe(false)
      expect(beforeReplace).not.toHaveBeenCalled()
      expect(deps.replaceModel).not.toHaveBeenCalled()
      expect(deps.log).toHaveBeenCalledWith('info', 'tool-models.retired-kept', expect.stringContaining('Claude Code'), { provider: 'claude', model: 'claude-opus-5' })

      await expect(checker.check('claude')).resolves.toEqual({ status: 'unavailable', model: 'claude-opus-5', replacement: 'claude-sonnet-5' })
      expect(deps.replaceModel).not.toHaveBeenCalled()
    })

    it('swaps a retired Claude Code model for the newest one of its family at startup', async () => {
      const { deps, checker } = setup({
        listModels: vi.fn(async () => ['claude-haiku-4-5', 'claude-opus-4-8', 'claude-sonnet-5']),
        modelHints: vi.fn(async () => ({ claude: { retired: ['claude-opus-5'] } })),
      }, { claude: { apiKey: 'sk', model: 'claude-opus-5', identity: 'x' } })
      await expect(checker.replaceRetired('claude')).resolves.toBe(true)
      expect(deps.replaceModel).toHaveBeenCalledWith('claude', 'claude-opus-5', 'claude-opus-4-8', expect.any(Function))
    })

    it('keeps a Sonnet customer on Sonnet when it suggests a replacement before a launch', async () => {
      const { checker } = setup({
        listModels: vi.fn(async () => ['claude-haiku-4-5', 'claude-opus-4-8', 'claude-sonnet-5']),
      }, { claude: { apiKey: 'sk', model: 'claude-sonnet-4-5', identity: 'x' } })
      await expect(checker.check('claude')).resolves.toEqual({ status: 'unavailable', model: 'claude-sonnet-4-5', replacement: 'claude-sonnet-5' })
    })

    it('waits for an async pre-write check before refreshing the Codex menu at startup, and does not write when it refuses', async () => {
      const order: string[] = []
      function outdatedCodex() {
        return setup({
          listModels: vi.fn(async () => ['gpt-6-astra', 'gpt-6.1-sol']),
          pickerOutdated: vi.fn(() => true),
          refreshPicker: vi.fn(async () => { order.push('write') }),
        }, { codex: { apiKey: 'sk', model: 'gpt-6-astra', identity: 'x' } })
      }
      async function closed(): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push('checked')
      }
      await expect(outdatedCodex().checker.syncPicker('codex', { beforeRefresh: closed })).resolves.toBe(true)
      expect(order).toEqual(['checked', 'write'])

      const open = outdatedCodex()
      await expect(open.checker.syncPicker('codex', { beforeRefresh: async () => { throw new Error('Codex 可能正在运行，本次暂不写入') } })).resolves.toBe(false)
      expect(open.deps.refreshPicker).not.toHaveBeenCalled()
      expect(open.deps.log).toHaveBeenCalledWith('warn', 'tool-models.picker-refresh-failed', expect.any(String), { provider: 'codex', reason: 'Codex 可能正在运行，本次暂不写入' })
    })

    it('does not swap at startup for an account that took over while the list was loading', async () => {
      let finish!: (models: string[]) => void
      const target = { apiKey: 'sk-account-a', model: 'claude-opus-5', identity: 'A' }
      const { deps, checker } = setup({
        listModels: vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve })),
        modelHints: vi.fn(async () => ({ claude: { retired: ['claude-opus-5'] } })),
      }, { claude: target })
      const pending = checker.replaceRetired('claude')
      await vi.waitFor(() => expect(deps.listModels).toHaveBeenCalled())
      target.identity = 'B'
      finish(['claude-opus-5-5'])
      await expect(pending).resolves.toBe(false)
      expect(deps.replaceModel).not.toHaveBeenCalled()
    })
  })
})
