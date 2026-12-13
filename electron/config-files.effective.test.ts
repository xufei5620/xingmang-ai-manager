import fs from 'node:fs'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { parseCodexToml } from './codex-config-syntax'
import { ConfigBackupStore } from './backups'
import { providerBaseUrls, type ProviderId } from './catalog'
import {
  applyProviderModelReplace,
  canLaunchManagedProvider,
  claudeModelPickerNeedsRefresh,
  claudeForeignSettingsSnapshotName,
  codexAuthSnapshotPaths,
  codexConfigSnapshotPaths,
  fillRelayTemplateDefaults,
  inspectProviderConfig,
  planProviderModelReplace,
  planProviderPickerRefresh,
  providerAccountMode,
  providerConfigPaths,
  saveProviderConfig,
  switchProviderToOfficialAccount,
  toNativeConfigSummary,
} from './config-files'
import { catalogFixture, chatGptTokens, directoryFileSnapshot, providerRoots, removeTemporaryHomes, temporaryHome } from './config-files.test-support'

afterEach(() => {
  vi.restoreAllMocks()
  removeTemporaryHomes()
})

function nativeFile(provider: ProviderId, original: string) {
  const roots = providerRoots(temporaryHome())
  const [file] = providerConfigPaths(provider, roots)
  const directory = path.dirname(file)
  fs.mkdirSync(directory, { recursive: true })
  const write = (text: string) => fs.writeFileSync(file, text)
  const read = () => fs.readFileSync(file, 'utf8')
  write(original)
  return {
    file, roots, write, read,
    all: () => directoryFileSnapshot(directory),
    inspect: () => inspectProviderConfig(provider, roots, providerBaseUrls),
    save: (model: string) => saveProviderConfig(provider, 'test-relay', model, 'merge', roots, {}, providerBaseUrls),
    official: () => switchProviderToOfficialAccount(provider, roots, {}, providerBaseUrls),
  }
}

describe('effective Grok model selection', () => {
  it.each(['', 'allowed_models = ["personal", "grok"]'])('preserves Grok comments and preferences through two account writes with %s', (policy) => {
    const config = nativeFile('grok', [
      '# local preferences', '[models]', 'default = "personal" # active alias', policy, '[model.personal]',
      'model = "grok-4.5" # project model', '[cli]', 'auto_update = false', '',
    ].join('\r\n'))
    config.save('grok-4.6')
    config.save('grok-4.6')
    expect(config.read()).toContain('# local preferences\r\n')
    expect(config.read()).toContain('default = "grok" # active alias\r\n')
    expect(config.read()).toContain('model = "grok-4.5" # project model\r\n')
    expect(config.inspect()).toMatchObject({ matchesRelay: true, model: 'grok-4.6' })
  })

  function grokFile(policy: string, selected = false) {
    return nativeFile('grok', [
      '[models]', policy, selected ? 'default = "grok"' : '',
      '[model.personal]', 'model = "grok-4.5"', 'base_url = "https://personal.invalid"', 'api_key = "private-fixture"',
      '[features]', 'video_gen = true',
      ...(selected ? ['[model.grok]', 'model = "grok-4.6"', 'api_key = "test-relay"', 'base_url = "' + providerBaseUrls.grok + '"'] : []),
    ].join('\n'))
  }

  it.each(['allowed_models = ["personal"]', 'allowed_models = []', 'allowed_models = "grok"',
    'allowed_models = [3]', 'hidden_models = ["grok-4.6"]', 'disabled_models = ["grok"]',
  ])('refuses a bypass of %s without writing any file', (policy) => {
    const config = grokFile(policy)
    const before = config.all()
    expect(() => config.save('grok-4.6')).toThrow(/Grok.*名单/)
    expect(config.all()).toEqual(before)
  })

  it.each(['', 'allowed_models = ["personal", "grok"]'])('honors a compatible policy %s on repeated saves', (policy) => {
    const config = grokFile(policy)
    config.save('grok-4.6')
    config.save('grok-4.6')
    expect(TOML.parse(config.read())).toMatchObject({
      models: { default: 'grok', allowed_models: policy ? ['personal', 'grok'] : ['grok'] },
      model: {
        personal: { model: 'grok-4.5', base_url: 'https://personal.invalid', api_key: 'private-fixture' },
        grok: { model: 'grok-4.6', base_url: providerBaseUrls.grok, api_key: 'test-relay' },
      },
      features: { video_gen: true },
    })
    expect(config.inspect().matchesRelay).toBe(true)
    expect(canLaunchManagedProvider(config.inspect())).toBe(true)
  })

  it.each([
    'model = "custom"\n[models]\nallowed_models = ["grok"]',
    '[models]\nallowed_models = ["grok", 1]',
    '[models]\n[model]\ngrok = "custom"',
    '[models]\ndefault = "personal"\nallowed_models = ["personal"]\n[model.personal]\napi_key = "private-fixture"',
  ])('keeps unfamiliar model or policy shapes intact without suggesting a reset (%#)', (text) => {
    const config = nativeFile('grok', text)
    const before = config.all()
    expect(config.inspect().configurationConflict).toBeTruthy()
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(() => config.save('grok-4.6')).toThrow(/(?:名单|模型|型号|models)/)
    expect(config.all()).toEqual(before)
  })

  it('never repurposes a private default alias to get around the policy', () => {
    const restricted = grokFile('default = "personal"\nallowed_models = ["personal"]')
    const before = restricted.all()
    expect(() => restricted.save('grok-4.6')).toThrow(/allowed_models/)
    expect(restricted.all()).toEqual(before)
    const consented = grokFile('default = "personal"\nallowed_models = ["personal", "grok"]')
    consented.save('grok-4.6')
    expect(TOML.parse(consented.read())).toMatchObject({
      models: { default: 'grok', allowed_models: ['personal', 'grok'] },
      model: { personal: { api_key: 'private-fixture', base_url: 'https://personal.invalid' }, grok: { api_key: 'test-relay' } },
    })
  })

  it('keeps a model-only personal alias intact when changing the default', () => {
    const config = nativeFile('grok', '[models]\ndefault = "personal"\nallowed_models = ["personal", "grok"]\n[model.personal]\nmodel = "grok-4.5"\n')
    config.save('grok-4.6')
    const parsed = TOML.parse(config.read())
    expect(parsed.models).toMatchObject({ default: 'grok', allowed_models: ['personal', 'grok'] })
    expect(parsed.model).toMatchObject({ grok: { model: 'grok-4.6' } })
    expect((parsed.model as Record<string, unknown>).personal).toEqual({ model: 'grok-4.5' })
  })

  it('does not take an inactive alias with its own credential when there is no selected model', () => {
    const config = nativeFile('grok', '[model.grok]\napi_key = "fixture-personal"\nmodel = "grok-4.5"\n')
    const before = config.all()
    expect(config.inspect().configurationConflict).toContain('[model.grok]')
    expect(() => config.save('grok-4.6')).toThrow(/model.grok/)
    expect(config.all()).toEqual(before)
  })

  it('does not leave only a personal service enabled on an official switch', () => {
    const config = grokFile('allowed_models = ["personal", "grok"]', true)
    const before = config.all()
    expect(() => config.official()).toThrow(/allowed_models/)
    expect(config.all()).toEqual(before)
  })

  it('does not send secondary requests to an explicitly selected foreign endpoint', () => {
    const config = grokFile('session_summary = "personal"', true)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    const before = config.all()
    expect(() => config.save('grok-4.6')).toThrow(/辅助/)
    expect(config.all()).toEqual(before)
  })

  it('does not endorse a stale relay entry after the user restricts models', () => {
    const config = grokFile('allowed_models = ["personal"]', true)
    const inspection = config.inspect()
    expect(inspection.matchesRelay).toBe(false)
    expect(providerAccountMode(inspection)).toBe('unknown')
    expect(canLaunchManagedProvider(inspection)).toBe(false)
    expect(inspection.configurationConflict).toContain('allowed_models')
    expect(JSON.stringify(toNativeConfigSummary(inspection))).not.toMatch(/personal|private-fixture|test-relay/)
    expect(() => config.official()).toThrow(/Grok.*名单/)
    expect(planProviderModelReplace('grok', 'grok-4.6', 'grok-5', config.roots).status).not.toBe('rewrite')
  })

  it('checks the proposed model as well as the existing one before an automatic replacement', () => {
    const config = grokFile('disabled_models = ["grok-5"]', true)
    expect(canLaunchManagedProvider(config.inspect())).toBe(true)
    expect(planProviderModelReplace('grok', 'grok-4.6', 'grok-5', config.roots).status).not.toBe('rewrite')
  })
})

describe('Claude backend policy', () => {
  it.each(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'claude_code_use_bedrock',
  ])('never labels a user-level %s override as an active account connection', (name) => {
    const env = { ANTHROPIC_BASE_URL: providerBaseUrls.claude, ANTHROPIC_AUTH_TOKEN: 'test-relay', [name]: '1' }
    const config = nativeFile('claude', JSON.stringify({ env, enabledPlugins: { personal: true } }))
    const before = config.all()
    expect(config.inspect().configurationConflict).toContain(name.toUpperCase())
    expect(config.inspect().matchesRelay).toBe(false)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(() => config.save('claude-sonnet-5')).toThrow(/settings.json/)
    expect(() => config.official()).toThrow(/settings.json/)
    expect(config.all()).toEqual(before)
    config.write(JSON.stringify({ env: { ...env, [name]: 'false' }, enabledPlugins: { personal: true } }))
    config.save('claude-sonnet-5')
    expect(config.inspect().matchesRelay).toBe(true)
    expect(JSON.parse(config.read())).toMatchObject({ env: { [name]: 'false' }, enabledPlugins: { personal: true } })
  })

  it.each([[], 'external-setting', null])('does not overwrite a malformed Claude env (%#)', (env) => {
    const config = nativeFile('claude', JSON.stringify({ env, enabledPlugins: { personal: true } }))
    const before = config.all()
    expect(config.inspect().configurationConflict).toMatch(/settings.json.*env/)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(() => config.save('claude-opus-5')).toThrow(/settings.json.*env/)
    expect(config.all()).toEqual(before)
  })

  it('omits credentials in a custom URL and never sends an entire short key in the preview', () => {
    const env = { ANTHROPIC_BASE_URL: 'https://private-user:mock-password@service.invalid/fixture?token=private-query#private-hash', ANTHROPIC_AUTH_TOKEN: 'xyz' }
    const config = nativeFile('claude', JSON.stringify({ env }))
    const view = toNativeConfigSummary(config.inspect())
    expect(JSON.stringify(view)).not.toMatch(/private-user|mock-password|private-query|private-hash|xyz/)
    expect(view.actualBaseUrl).toBeTruthy()
    expect(config.inspect().actualBaseUrl).toBe(env.ANTHROPIC_BASE_URL)
  })

  it.each(['https://service.invalid/private-path/v1', 'private-path', 'https://xm.solov.cc/private-path/../v1'])('keeps a private path or pasted secret out of the renderer (%#)', (url) => {
    const config = nativeFile('claude', JSON.stringify({ env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: 'fixture' } }))
    const view = toNativeConfigSummary(config.inspect())
    expect(view.actualBaseUrl).toBeTruthy()
    expect(JSON.stringify(view)).not.toContain('private-path')
  })

  it('retains the public relay address for site and line comparisons', () => {
    const config = nativeFile('claude', JSON.stringify({ env: { ANTHROPIC_BASE_URL: providerBaseUrls.claude, ANTHROPIC_AUTH_TOKEN: 'fixture' } }))
    expect(toNativeConfigSummary(config.inspect()).actualBaseUrl).toBe(providerBaseUrls.claude)
  })

  it('protects a cloud backend before the first merge and does not include values in the conflict', () => {
    const config = nativeFile('claude', JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: 'private-setting' } }))
    const before = config.all()
    expect(() => config.save('claude-opus-5')).toThrow(/CLAUDE_CODE_USE_BEDROCK/)
    expect(config.inspect().configurationConflict).not.toContain('private-setting')
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(config.all()).toEqual(before)
  })
})

describe('Claude account round trips', () => {
  function claudeFile(original: Record<string, unknown>) {
    const config = nativeFile('claude', JSON.stringify(original))
    const snapshot = path.join(path.dirname(config.file), claudeForeignSettingsSnapshotName)
    const models = ['claude-sonnet-5', 'claude-opus-5']
    return {
      ...config, snapshot,
      connect: (model = models[0]) => saveProviderConfig('claude', 'test-relay', model, 'merge', config.roots, {}, providerBaseUrls, undefined, models),
    }
  }

  it.each([{ env: { ANTHROPIC_API_KEY: 'foreign-fixture' } }, { apiKeyHelper: 'foreign-fixture' }])('does not report standalone custom credentials as official', (settings) => {
    const config = nativeFile('claude', JSON.stringify(settings))
    const inspection = config.inspect()
    expect(providerAccountMode(inspection)).toBe('unknown')
    expect(canLaunchManagedProvider(inspection)).toBe(false)
    expect(JSON.stringify(toNativeConfigSummary(inspection))).not.toContain('foreign-fixture')
    config.save('claude-fixture')
    expect(config.inspect().matchesRelay).toBe(true)
    config.official()
    expect(config.read()).not.toContain('foreign-fixture')
    expect(providerAccountMode(config.inspect())).toBe('official')
  })

  it('restores a third-party endpoint, key, helper and model together only on explicit backup restore', () => {
    const original = {
      env: { ANTHROPIC_BASE_URL: 'https://private.invalid', ANTHROPIC_API_KEY: 'foreign-secret', ANTHROPIC_MODEL: 'foreign-model', OTHER: 'keep' },
      apiKeyHelper: 'foreign-helper', theme: 'dark', enabledPlugins: { personal: true },
    }
    const config = claudeFile(original)
    const backups = new ConfigBackupStore({ userDataDirectory: temporaryHome(), providerRoots: config.roots })
    const backup = backups.create('claude', 'pre-save')
    const result = config.connect()
    expect(result.backups.some((file) => fs.readFileSync(file, 'utf8') === JSON.stringify(original))).toBe(true)
    config.connect('claude-opus-5')
    expect(config.read()).not.toMatch(/foreign-|private\.invalid/)
    expect(fs.readFileSync(config.snapshot, 'utf8')).not.toMatch(/foreign-|private\.invalid|test-relay/)
    config.official()
    expect(config.read()).not.toMatch(/foreign-|private\.invalid|test-relay|ANTHROPIC_|apiKeyHelper/)
    expect(JSON.parse(config.read())).toMatchObject({ theme: 'dark', enabledPlugins: { personal: true }, env: { OTHER: 'keep' } })
    backups.restore(backup.id)
    expect(JSON.parse(config.read())).toEqual(original)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
  })

  it('keeps a legacy snapshot recoverable without reactivating its unpaired credentials on official login', () => {
    const config = claudeFile({
      env: { ANTHROPIC_BASE_URL: providerBaseUrls.claude, ANTHROPIC_AUTH_TOKEN: 'test-relay', ANTHROPIC_DEFAULT_MODEL: 'sonnet' },
      permissions: { deny: ['Artifact', 'WebSearch'] }, skipWebFetchPreflight: false,
    })
    const legacy = { version: 1, env: { ANTHROPIC_API_KEY: 'old-fixture', ANTHROPIC_MODEL: 'foreign-model' }, settings: { apiKeyHelper: 'foreign-helper' } }
    fs.writeFileSync(config.snapshot, JSON.stringify(legacy))
    config.official()
    expect(config.read()).not.toMatch(/old-fixture|foreign-|test-relay/)
    expect(JSON.parse(config.read())).toMatchObject({
      env: { ANTHROPIC_DEFAULT_MODEL: 'sonnet' }, permissions: { deny: ['Artifact', 'WebSearch'] }, skipWebFetchPreflight: false,
    })
    expect(JSON.parse(fs.readFileSync(config.snapshot, 'utf8'))).toEqual(legacy)
  })

  it('does not withdraw pre-existing or subsequently changed choices on repeated saves', () => {
    const config = claudeFile({
      permissions: { deny: ['Artifact', 'WebSearch'], allow: ['Read'] }, skipWebFetchPreflight: false,
      env: { ANTHROPIC_DEFAULT_MODEL: 'sonnet' }, enabledPlugins: { other: true }, model: 'opus',
    })
    config.connect()
    config.connect('claude-opus-5')
    expect(JSON.parse(config.read()).skipWebFetchPreflight).toBe(false)
    config.official()
    expect(JSON.parse(config.read())).toMatchObject({
      permissions: { deny: ['Artifact', 'WebSearch'], allow: ['Read'] }, skipWebFetchPreflight: false,
      env: { ANTHROPIC_DEFAULT_MODEL: 'sonnet' }, enabledPlugins: { other: true }, model: 'opus',
    })

    config.connect()
    const updated = JSON.parse(config.read())
    updated.env.ANTHROPIC_DEFAULT_MODEL = 'haiku'
    updated.permissions.deny = ['Artifact', 'WebSearch', 'Write']
    updated.skipWebFetchPreflight = true
    config.write(JSON.stringify(updated))
    config.connect()
    expect(JSON.parse(config.read()).permissions.deny).toEqual(updated.permissions.deny)
    const changed = JSON.parse(config.read())
    changed.model = 'haiku'
    config.write(JSON.stringify(changed))
    config.official()
    expect(JSON.parse(config.read())).toMatchObject({
      permissions: { deny: updated.permissions.deny }, skipWebFetchPreflight: true,
      env: { ANTHROPIC_DEFAULT_MODEL: 'haiku' }, model: 'haiku',
    })
  })

  it('preserves user takeovers of fields originally added by the relay', () => {
    const config = claudeFile({})
    config.connect()
    const changed = JSON.parse(config.read())
    changed.env.ANTHROPIC_DEFAULT_MODEL = 'haiku'
    changed.skipWebFetchPreflight = false
    changed.permissions.deny = ['DesignSync', 'WebSearch']
    config.write(JSON.stringify(changed))
    config.connect('claude-opus-5')
    expect(JSON.parse(config.read()).permissions.deny).toEqual(['DesignSync', 'WebSearch'])
    config.official()
    expect(JSON.parse(config.read())).toMatchObject({
      env: { ANTHROPIC_DEFAULT_MODEL: 'haiku' }, permissions: { deny: ['WebSearch'] }, skipWebFetchPreflight: false,
    })
  })

  it('keeps a pre-existing Default with the same name when automatically replacing a retired model', () => {
    const config = claudeFile({ env: { ANTHROPIC_DEFAULT_MODEL: 'claude-sonnet-5' } })
    config.connect()
    const plan = planProviderModelReplace('claude', 'claude-sonnet-5', 'claude-opus-5', config.roots)
    if (plan.status !== 'rewrite') throw new Error('expected a targeted model update')
    applyProviderModelReplace('claude', plan, config.roots)
    expect(JSON.parse(config.read())).toMatchObject({ model: 'claude-opus-5', env: { ANTHROPIC_DEFAULT_MODEL: 'claude-sonnet-5' } })
    config.official()
    expect(JSON.parse(config.read()).env.ANTHROPIC_DEFAULT_MODEL).toBe('claude-sonnet-5')
  })

  it('respects removed defaults and model menus through refresh and repeated saves', () => {
    const config = claudeFile({})
    config.connect()
    const changed = JSON.parse(config.read())
    delete changed.env.ANTHROPIC_DEFAULT_MODEL
    delete changed.modelPicker
    config.write(JSON.stringify(changed))
    const models = ['claude-sonnet-5', 'claude-opus-5']
    for (let round = 0; round < 3; round++) {
      expect(claudeModelPickerNeedsRefresh(models, models[0], config.roots)).toBe(false)
      expect(planProviderPickerRefresh('claude', models[0], models, config.roots).status).toBe('current')
      config.connect()
      expect(JSON.parse(config.read()).env).not.toHaveProperty('ANTHROPIC_DEFAULT_MODEL')
      expect(JSON.parse(config.read())).not.toHaveProperty('modelPicker')
    }
    config.official()
    expect(JSON.parse(config.read()).env).not.toHaveProperty('ANTHROPIC_DEFAULT_MODEL')
  })

  it('leaves an unrecognized snapshot version and the live settings intact', () => {
    const config = claudeFile({ theme: 'dark' })
    fs.writeFileSync(config.snapshot, JSON.stringify({ version: 42, other: 'preserve' }))
    const before = config.all()
    expect(() => config.connect()).toThrow(/旧设置/)
    expect(config.all()).toEqual(before)
  })

  it('withdraws only additions from the startup template for arbitrary existing deny lists and plugin preferences', () => {
    fc.assert(fc.property(fc.subarray(['Artifact', 'WebSearch', 'DesignSync', 'Read']), fc.boolean(), (deny, enabled) => {
      const config = claudeFile({
        env: { ANTHROPIC_AUTH_TOKEN: 'test-relay', ANTHROPIC_BASE_URL: providerBaseUrls.claude },
        permissions: { deny }, enabledPlugins: { mine: enabled },
      })
      fillRelayTemplateDefaults('claude', config.roots, providerBaseUrls)
      config.official()
      const official = JSON.parse(config.read())
      expect(official.permissions?.deny ?? []).toEqual(deny)
      expect(official.enabledPlugins).toEqual({ mine: enabled })
      expect(official).not.toHaveProperty('skipWebFetchPreflight')
    }), { numRuns: 20 })
  })

  it('preserves a model override added by the user during a relay session until the user resolves it', () => {
    const config = claudeFile({})
    config.connect()
    const changed = JSON.parse(config.read())
    changed.env.ANTHROPIC_MODEL = 'private-fixture'
    config.write(JSON.stringify(changed))
    const before = config.all()
    expect(config.inspect().configurationConflict).toContain('ANTHROPIC_MODEL')
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(() => config.connect()).toThrow(/ANTHROPIC_MODEL/)
    expect(config.all()).toEqual(before)
    expect(JSON.stringify(toNativeConfigSummary(config.inspect()))).not.toContain('private-fixture')
  })

  it('blocks a newly mixed relay and third-party key without deleting it or sending it to official', () => {
    const config = claudeFile({})
    config.connect()
    const changed = JSON.parse(config.read())
    changed.env.ANTHROPIC_API_KEY = 'updated-foreign-key'
    config.write(JSON.stringify(changed))
    const before = config.all()
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(() => config.official()).toThrow(/ANTHROPIC_API_KEY/)
    expect(config.all()).toEqual(before)
  })
})

describe('effective Codex account selection', () => {
  const thirdParty = [
    'model_provider = "lab"',
    'model = "lab-only"',
    'approval_policy = "never"',
    '[model_providers.lab]',
    'name = "Private"',
    'base_url = "https://lab.invalid/v1"',
    'wire_api = "responses"',
    '[profiles.daily]',
    'model = "custom-model"',
    '',
  ].join('\n')

  it('never launches ChatGPT tokens against a relay and still permits a deliberate official repair', () => {
    const config = nativeFile('codex', '')
    config.save('gpt-5.5')
    fs.writeFileSync(codexAuthSnapshotPaths(config.roots).active, JSON.stringify({
      OPENAI_API_KEY: 'test-relay', auth_mode: 'chatgpt', tokens: chatGptTokens(),
    }))
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(config.inspect().matchesRelay).toBe(false)
    config.official()
    expect(config.inspect().actualBaseUrl).toBe('')
  })

  it('keeps the third-party provider inactive on both sides and restores it only from the chosen backup', () => {
    const config = nativeFile('codex', thirdParty)
    const auth = codexAuthSnapshotPaths(config.roots)
    const paths = codexConfigSnapshotPaths(config.roots)
    const login = { auth_mode: 'chatgpt', tokens: chatGptTokens() }
    fs.writeFileSync(auth.active, JSON.stringify(login))
    const backups = new ConfigBackupStore({ userDataDirectory: temporaryHome(), providerRoots: config.roots })
    const backup = backups.create('codex', 'pre-save')
    const lab = { name: 'Private', base_url: 'https://lab.invalid/v1', wire_api: 'responses' }
    for (let round = 0; round < 2; round++) {
      config.save('gpt-5.5')
      config.save('gpt-5.5')
      const relay = TOML.parse(config.read())
      expect(relay.model_provider).not.toBe('lab')
      expect(relay.model_providers).toMatchObject({ lab, [String(relay.model_provider)]: { base_url: providerBaseUrls.codex } })
      expect(config.inspect().matchesRelay).toBe(true)
      expect(JSON.parse(fs.readFileSync(auth.active, 'utf8'))).toEqual({ OPENAI_API_KEY: 'test-relay' })
      config.official()
      for (const file of [paths.active, paths.chatgpt]) {
        const parsed = TOML.parse(fs.readFileSync(file, 'utf8'))
        expect(parsed).not.toHaveProperty('model_provider')
        expect(parsed).not.toHaveProperty('model')
        expect(parsed).toMatchObject({ approval_policy: 'never', model_providers: { lab }, profiles: { daily: { model: 'custom-model' } } })
      }
      expect(config.inspect()).toMatchObject({ matchesRelay: false, codexAuthMode: 'chatgpt', actualBaseUrl: '', hasApiKey: false })
      expect(canLaunchManagedProvider(config.inspect())).toBe(true)
      expect(JSON.parse(fs.readFileSync(auth.active, 'utf8'))).toEqual(login)
    }
    backups.restore(backup.id)
    expect(config.read()).toBe(thirdParty)
    expect(config.inspect().codexCustomProvider).toBe(true)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
  })

  it('does not bring foreign endpoint overrides into either selected account', () => {
    const config = nativeFile('codex', 'openai_base_url = "https://other.invalid"\nchatgpt_base_url = "https://private.invalid"\n' + thirdParty)
    expect(config.inspect().codexCustomProvider).toBe(true)
    config.save('gpt-5.5')
    for (const selected of ['relay', 'official']) {
      if (selected === 'official') config.official()
      const parsed = TOML.parse(config.read())
      expect(parsed).not.toHaveProperty('openai_base_url')
      expect(parsed).not.toHaveProperty('chatgpt_base_url')
      expect(parsed.model_providers).toMatchObject({ lab: { base_url: 'https://lab.invalid/v1' } })
      expect(providerAccountMode(config.inspect())).toBe(selected)
    }
  })

  it('neutralizes a pre-existing official snapshot that actually selects another server', () => {
    const config = nativeFile('codex', '')
    config.save('gpt-5.5')
    const paths = codexConfigSnapshotPaths(config.roots)
    fs.writeFileSync(paths.chatgpt, 'openai_base_url = "https://other.invalid"\n' + thirdParty)
    config.official()
    const parsed = TOML.parse(config.read())
    expect(parsed).not.toHaveProperty('openai_base_url')
    expect(parsed).not.toHaveProperty('model_provider')
    expect(parsed.model_providers).toMatchObject({ lab: { base_url: 'https://lab.invalid/v1' } })
    expect(config.inspect().actualBaseUrl).toBe('')
  })

  it('keeps a revised user provider when saving over an older relay snapshot', () => {
    const config = nativeFile('codex', thirdParty)
    config.save('gpt-5.5')
    config.official()
    config.write(config.read().replace('lab.invalid', 'changed.invalid'))
    config.save('gpt-5.5')
    expect(TOML.parse(config.read()).model_providers).toMatchObject({ lab: { base_url: 'https://changed.invalid/v1' } })
    config.official()
    expect(TOML.parse(config.read()).model_providers).toMatchObject({ lab: { base_url: 'https://changed.invalid/v1' } })
  })
})

describe('Codex startup inputs shared by Desktop and CLI', () => {
  it('rejects an active legacy profile without dropping its definition or altering auth', () => {
    const config = nativeFile('codex', 'profile = "daily"\n[profiles.daily]\nmodel = "custom"\n')
    const before = config.all()
    expect(config.inspect().configurationConflict).toMatch(/profile.*注释/)
    expect(config.inspect().configBroken).not.toBe(true)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(() => config.save('gpt-5.5')).toThrow(/profile/)
    expect(config.all()).toEqual(before)
    config.write('# ' + config.read())
    config.save('gpt-5.5')
    expect(TOML.parse(config.read()).profiles).toEqual({ daily: { model: 'custom' } })
    expect(config.inspect().matchesRelay).toBe(true)
    config.write('profile = "daily"\n' + config.read())
    expect(config.inspect().matchesRelay).toBe(false)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
  })

  it('validates the destination snapshot before switching and retains a recoverable active profile', () => {
    const config = nativeFile('codex', 'approval_policy = "never"\n')
    config.save('gpt-5.5')
    fs.writeFileSync(codexConfigSnapshotPaths(config.roots).chatgpt, 'profile = "daily"\n[profiles.daily]\nmodel = "local"\n')
    const before = config.all()
    expect(() => config.official()).toThrow(/profile/)
    expect(config.all()).toEqual(before)
  })

  it.each([null, '{}', '{"models":[]}', '{"models":[{"slug":"partial"}]}', 'private-fixture'])('rejects an unreadable custom catalog (%s) without resetting the config', (text) => {
    const config = nativeFile('codex', 'model_catalog_json = "custom.json"\n')
    if (text !== null) fs.writeFileSync(path.join(config.roots.codexHome, 'custom.json'), text)
    const before = config.all()
    expect(config.inspect().configurationConflict).toMatch(/model_catalog_json/)
    expect(config.inspect().configurationConflict).not.toMatch(/custom\.json|private-fixture|重置/)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(() => config.save('gpt-5.5')).toThrow(/model_catalog_json/)
    expect(config.all()).toEqual(before)
  })

  it('retains a valid custom catalog, then detects content changes independently of config.toml', () => {
    const config = nativeFile('codex', 'model_catalog_json = "custom.json"\n')
    const file = path.join(config.roots.codexHome, 'custom.json')
    const text = catalogFixture('my-custom-model')
    fs.writeFileSync(file, text)
    config.save('gpt-5.5')
    expect(TOML.parse(config.read()).model_catalog_json).toBe('custom.json')
    expect(fs.readFileSync(file, 'utf8')).toBe(text)
    expect(config.inspect().matchesRelay).toBe(true)
    fs.writeFileSync(file, '{}')
    expect(config.inspect().matchesRelay).toBe(false)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    fs.writeFileSync(file, text)
    config.official()
    expect(TOML.parse(config.read()).model_catalog_json).toBe('custom.json')
  })

  it('never opens a catalog selected outside the approved Codex directory or through a link', () => {
    const config = nativeFile('codex', '')
    const other = path.join(config.roots.userHome, 'outside.json')
    fs.writeFileSync(other, catalogFixture('outside'))
    const link = path.join(config.roots.codexHome, 'linked.json')
    fs.linkSync(other, link)
    const open = vi.spyOn(fs, 'openSync')
    for (const candidate of [other, '../outside.json', 'linked.json', '//server/folder/private.json', 'file:///outside.json']) {
      config.write('model_catalog_json = ' + JSON.stringify(candidate) + '\n')
      expect(config.inspect().configurationConflict).toContain('model_catalog_json')
      expect(() => config.save('gpt-5.5')).toThrow(/model_catalog_json/)
    }
    expect(open.mock.calls.some(([file]) => file === other || file === link)).toBe(false)
  })

  it('rechecks the catalog before activating a config and rolls back earlier writes', () => {
    const config = nativeFile('codex', 'model_catalog_json = "catalog.json"\nmodel = "original"\n')
    const catalog = path.join(path.dirname(config.file), 'catalog.json')
    fs.writeFileSync(catalog, catalogFixture('gpt-5.5'))
    const { chatgpt, active } = codexConfigSnapshotPaths(config.roots)
    const before = config.read()
    let snapshotWritten = false
    expect(() => saveProviderConfig('codex', 'test-relay', 'gpt-5.5', 'merge', config.roots, {
      beforeReplace(file) {
        if (file !== active) return
        snapshotWritten = fs.existsSync(chatgpt)
        fs.writeFileSync(catalog, '{}')
      },
    }, providerBaseUrls)).toThrow(/model_catalog_json/)
    expect(snapshotWritten).toBe(true)
    expect(fs.existsSync(chatgpt)).toBe(false)
    expect(config.read()).toBe(before)
    expect(fs.existsSync(codexAuthSnapshotPaths(config.roots).active)).toBe(false)
    expect(fs.readFileSync(catalog, 'utf8')).toBe('{}')
  })

  it('validates the catalog being installed, not a stale file already on disk', () => {
    const config = nativeFile('codex', 'model_catalog_json = "xingmang-models.json"\n')
    const save = (catalog: string) => saveProviderConfig('codex', 'fixture', 'gpt-5.5', 'merge', config.roots, {}, providerBaseUrls,
      undefined, undefined, undefined, catalog)
    save(catalogFixture('gpt-5.5'))
    expect(config.inspect().matchesRelay).toBe(true)
    const before = config.all()
    expect(() => save('{}')).toThrow(/model_catalog_json/)
    expect(config.all()).toEqual(before)
  })
})

describe('Codex TOML syntax support', () => {
  it.each([
    'model_providers = { lab = { name = "A, # }", base_url = "https://lab.invalid/v1" } } # service',
    'model_providers = {\n  lab = { name = "A, # }", base_url = "https://lab.invalid/v1" }, # service\n  extra = { name = "B" },\n}',
  ])('keeps comments when extending a closed provider table (%#)', (providers) => {
    const config = nativeFile('codex', [
      '# preferences', 'model_provider = "lab"', providers, 'approval_policy = "on-request" # ask',
      '[profiles.daily]', 'model = "project" # personal', '',
    ].join('\n'))
    for (let round = 0; round < 2; round += 1) {
      for (const write of [() => config.save('gpt-5.5'), config.official]) {
        write()
        for (const comment of ['# preferences', '# service', '# ask', '# personal']) expect(config.read()).toContain(comment)
        expect(parseCodexToml(config.read())).toMatchObject({
          approval_policy: 'on-request', profiles: { daily: { model: 'project' } },
          model_providers: { lab: { name: 'A, # }', base_url: 'https://lab.invalid/v1' } },
        })
      }
    }
  })

  it('merges across multiline inline tables and newer escapes while keeping comments, literal strings and unrelated bytes', () => {
    const userText = [
      '# Example { #, }',
      'xm = {',
      '  text = "hello\\x21\\e", # inline comment',
      '  other = { nested = "# not a } or a comment", },',
      '  literals = [\'\\x21\', "\\\\e"],',
      '}',
      'description = """multiline',
      'a = { # keep as string',
      '}"""',
      '',
    ].join('\r\n')
    const config = nativeFile('codex', 'model = "gpt-5\\x2e5"\r\n' + userText)
    expect(config.inspect().configBroken).not.toBe(true)
    expect(config.inspect().model).toBe('gpt-5.5')
    config.save('gpt-5.5')
    config.save('gpt-5.6')
    expect(config.inspect()).toMatchObject({ model: 'gpt-5.6', matchesRelay: true })
    expect(config.read()).toContain(userText)
    expect(planProviderModelReplace('codex', 'gpt-5.6', 'gpt-5.7', config.roots).status).toBe('rewrite')
    config.official()
    expect(config.read()).toContain(userText)
    expect(config.inspect().model).toBe('gpt-5.5')
    expect(config.inspect().actualBaseUrl).toBe('')
  })

  it('does not hide a selected profile inside otherwise valid newer TOML', () => {
    const config = nativeFile('codex', 'ui = {\n  theme = "dark",\n}\nprofile = "daily"\n[profiles.daily]\nmodel = "mine"\n')
    expect(config.inspect().configurationConflict).toContain('profile')
    expect(() => config.save('gpt-5.5')).toThrow(/profile/)
  })

  it('preserves valid mixed arrays when the writer cannot safely merge them and never recommends a reset', () => {
    const config = nativeFile('codex', 'tools = [1, "secret-setting"]\n')
    const before = config.all()
    expect(config.inspect().configBroken).not.toBe(true)
    expect(config.inspect().configurationConflict).toMatch(/TOML/)
    expect(config.inspect().configurationConflict).not.toMatch(/重置|损坏|secret-setting/)
    expect(canLaunchManagedProvider(config.inspect())).toBe(false)
    expect(() => config.save('gpt-5.5')).toThrow(/安全.*TOML/)
    expect(() => saveProviderConfig('codex', 'fixture', 'gpt-5.5', 'repair', config.roots, {}, providerBaseUrls)).toThrow(/TOML/)
    expect(config.all()).toEqual(before)
  })
})
