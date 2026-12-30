import { describe, expect, it, vi } from 'vitest'
import type { AccountKey, AppConfigSummary } from '../ipc-contract'
import type { ExternalClientStatus } from '../external-client-contract'
import { connectExternalClient, connectsAutomatically, pickExternalCredential, pickExternalModel, type ExternalConnectPorts } from './external-connect'

const none = { hasApiKey: false, matchesRelay: false, model: '' }
const own = (model: string) => ({ hasApiKey: true, matchesRelay: true, configurationOwnership: 'account', model })
const providers = (given: object) => ({ codex: none, claude: none, grok: none, gemini: none, ...given }) as unknown as AppConfigSummary['providers']
const key = (id: number, group: string, name = 'k', status = 1) => ({ id, group, name, status }) as unknown as AccountKey
const status = (given: object) => ({ tool: 'claudeDesktop', installed: true, pristine: true, running: false, configurationSource: 'missing', ...given }) as unknown as ExternalClientStatus

describe('desktop app connection', () => {
  it('touches only a client nobody has configured yet', () => {
    expect(connectsAutomatically(status({}))).toBe(true)
    for (const given of [{ pristine: false }, { pristine: undefined }, { running: true }, { configurationSource: 'other' }, { configurationSource: 'unknown' },
      { configurationError: '读不了' }, { detectionError: '失败' }, { cachedAt: 'x' }, { installed: false }]) {
      expect(connectsAutomatically(status(given)), JSON.stringify(given)).toBe(false)
    }
    expect(connectsAutomatically(status({ tool: 'workbuddy', running: true, configurationSource: 'other' }))).toBe(true)
  })

  it('prefers the tool\'s own key, then the Claude Code group, and never gives Claude Desktop another vendor\'s model', () => {
    expect(pickExternalCredential('claudeDesktop', providers({ claude: own('claude-opus') }), [], null)).toEqual({ credential: { kind: 'configured', provider: 'claude' }, model: 'claude-opus' })
    const keys = [key(1, 'Claude-old'), key(2, 'Claude-now', 'xingmang-claude')]
    expect(pickExternalCredential('claudeDesktop', providers({ codex: own('gpt') }), keys, { name: 'xingmang-claude', group: 'Claude-now' })?.credential).toEqual({ kind: 'account', keyId: 2 })
    expect(pickExternalCredential('claudeDesktop', providers({ codex: own('gpt') }), [], null)).toEqual({ credential: { kind: 'configured', provider: 'codex' }, model: '' })
    expect(pickExternalCredential('workbuddy', providers({}), [], null)).toBeNull()
    expect(pickExternalModel('claudeDesktop', '', ['gpt-6'])).toBeNull()
    expect(pickExternalModel('workbuddy', '', ['gpt-6'])).toBeNull()
  })

  function ports(overrides: Partial<ExternalConnectPorts> = {}): ExternalConnectPorts {
    return {
      readConfig: async () => ({ workspace: '', providers: providers({ codex: own('gpt-6') }) }),
      listKeys: async () => ({ keys: [] }) as never,
      usableGroups: async () => null,
      claudeKey: async () => null,
      ownModels: async () => [],
      listModels: async () => ['gpt-6'],
      configure: vi.fn(async () => undefined),
      ...overrides,
    }
  }

  it.each([true, false])('connects standalone WorkBuddy with a model offered by its account key (automatic: %s)', async automatic => {
    const listModels = vi.fn(async () => ['dall-e-3', 'codex-auto-review', 'gpt-6-astra'])
    const given = ports({
      readConfig: async () => ({ workspace: '', providers: providers({}) }),
      listKeys: async () => ({ keys: [key(1, 'gone'), key(2, 'ok', 'disabled', 2), key(3, 'ok')] }) as never,
      usableGroups: async () => ['ok'],
      listModels,
    })
    const credential = { kind: 'account', keyId: 3 }
    expect(await connectExternalClient('workbuddy', given, () => true, automatic)).toBe('connected')
    expect(listModels).toHaveBeenCalledExactlyOnceWith(credential)
    expect(given.configure).toHaveBeenCalledExactlyOnceWith('workbuddy', {
      credential, model: 'gpt-6-astra', ...(automatic ? { automatic: true } : {}),
    })
  })

  it('never invents an interactive model or writes for a stale standalone WorkBuddy login', async () => {
    const given = ports({
      readConfig: async () => ({ workspace: '', providers: providers({}) }),
      listKeys: async () => ({ keys: [key(3, 'ok')] }) as never,
      listModels: async () => ['gpt-image-1', 'text-embedding-3-small', 'codex-auto-review'],
    })
    expect(await connectExternalClient('workbuddy', given, () => true, true)).toBe('no-model')
    let current = true
    const listModels = async () => { current = false; return ['gpt-6'] }
    expect(await connectExternalClient('workbuddy', { ...given, listModels }, () => current, false)).toBe('stale')
    expect(given.configure).not.toHaveBeenCalled()
  })

  it('writes nothing once the account has changed', async () => {
    const given = ports()
    let current = true
    const listModels = async () => { current = false; return ['gpt-6'] }
    expect(await connectExternalClient('workbuddy', { ...given, listModels }, () => current, true)).toBe('stale')
    expect(given.configure).not.toHaveBeenCalled()
    expect(await connectExternalClient('workbuddy', given, () => true, true)).toBe('connected')
    expect(given.configure).toHaveBeenCalledExactlyOnceWith('workbuddy', { credential: { kind: 'configured', provider: 'codex' }, model: 'gpt-6', automatic: true })
  })

  it('never borrows a key left behind by the previous account, even though it points at the same site', async () => {
    const left = { hasApiKey: true, matchesRelay: true, configurationOwnership: 'unknown', configurationAccountMatched: false, model: 'gpt-6' }
    expect(pickExternalCredential('workbuddy', providers({ codex: left }), [], null)).toBeNull()
    expect(pickExternalCredential('workbuddy', providers({ codex: left }), [key(3, 'ok')], null)?.credential).toEqual({ kind: 'account', keyId: 3 })
    expect(pickExternalCredential('workbuddy', providers({ codex: left, claude: own('claude-opus') }), [], null)?.credential).toEqual({ kind: 'configured', provider: 'claude' })
    const given = ports({ readConfig: async () => ({ workspace: '', providers: providers({ codex: left }) }) })
    expect(await connectExternalClient('workbuddy', given, () => true, true)).toBe('no-key')
    expect(given.configure).not.toHaveBeenCalled()
  })

  it.each(['claudeDesktop', 'workbuddy'] as const)('never replaces the selected %s model to complete an account switch', async tool => {
    const given = ports({ listModels: async () => ['claude-opus-5', 'gpt-6'] })
    expect(await connectExternalClient(tool, given, () => true, false, 'claude-sonnet-4-6')).toBe('no-model')
    expect(given.configure).not.toHaveBeenCalled()
  })

  it('adds another offered model when the customer already has one of the same name, and writes nothing when none is left', async () => {
    const offered = ['codex-auto-review', 'gpt-6', 'gpt-6-astra', 'gpt-image-1']
    for (const given of [
      ports({ listModels: async () => offered, ownModels: async () => ['gpt-6', 'mine'] }),
      ports({
        readConfig: async () => ({ workspace: '', providers: providers({}) }), listKeys: async () => ({ keys: [key(3, 'ok')] }) as never,
        listModels: async () => offered.filter(id => id !== 'gpt-6-astra').concat('gpt-6-zeta'), ownModels: async () => ['gpt-6'],
      }),
    ]) {
      const result = await connectExternalClient('workbuddy', given, () => true, false)
      expect(result).toEqual({ kept: 'gpt-6', added: expect.stringMatching(/^gpt-6-(?:astra|zeta)$/) })
      expect(given.configure).toHaveBeenCalledExactlyOnceWith('workbuddy', expect.objectContaining({ model: (result as { added: string }).added }))
    }
    const full = ports({ listModels: async () => ['gpt-6', 'gpt-image-1'], ownModels: async () => ['gpt-6'] })
    expect(await connectExternalClient('workbuddy', full, () => true, false)).toBe('name-taken')
    expect(full.configure).not.toHaveBeenCalled()
  })

  it('writes nothing when the customer\'s own WorkBuddy models cannot be read or the account changes meanwhile', async () => {
    const unreadable = ports({ ownModels: async () => { throw new Error('读不了') } })
    await expect(connectExternalClient('workbuddy', unreadable, () => true, false)).rejects.toThrow('读不了')
    let current = true
    const changed = ports({ ownModels: async () => { current = false; return [] } })
    expect(await connectExternalClient('workbuddy', changed, () => current, false)).toBe('stale')
    expect(unreadable.configure).not.toHaveBeenCalled()
    expect(changed.configure).not.toHaveBeenCalled()
  })

  it('skips keys whose group the account can no longer use, and disabled keys', async () => {
    const given = ports({
      readConfig: async () => ({ workspace: '', providers: providers({}) }),
      listKeys: async () => ({ keys: [key(1, 'gone'), key(2, 'ok', 'k', 2)] }) as never,
      usableGroups: async () => ['ok'],
    })
    expect(await connectExternalClient('workbuddy', given, () => true, true)).toBe('no-key')
  })
})
