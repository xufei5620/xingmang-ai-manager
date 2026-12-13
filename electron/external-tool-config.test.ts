import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'jsonc-parser'
import {
  combineWorkBuddyInspections,
  createExternalToolConfig,
  externalToolConfigPath,
  followExternalToolKey,
  followExternalToolRoute,
  mergeExternalToolConfig,
  saveExternalToolConfig,
  inspectExternalToolConnection,
  openCodeAuthPath,
  resolveExternalToolProbeCredential,
  type ExternalToolConfigOptions,
  type ExternalToolId,
} from './external-tool-config'

const roots = { userHome: 'C:/Users/test', appData: 'C:/Users/test/AppData/Roaming', configHome: 'C:/Users/test/.config' }
const temporaryHomes: string[] = []
const platform = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux'

function temporaryHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-external-'))
  temporaryHomes.push(home)
  return home
}

function existingConfig(tool: ExternalToolId, content: string, filename?: string) {
  const home = temporaryHome()
  const defaultPath = externalToolConfigPath(tool, platform, { userHome: home })
  const target = filename ? path.join(path.dirname(defaultPath), filename) : defaultPath
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
  return { home, target }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const home of temporaryHomes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
})

describe('external tool configuration', () => {
  it('reports a saved WorkBuddy model without returning its credentials and respects model visibility', async () => {
    const home = temporaryHome()
    await saveExternalToolConfig('workbuddy', platform, { userHome: home }, { model: 'claude-test', apiKey: 'sk-private-test' })
    const inspect = () => inspectExternalToolConnection('workbuddy', platform, { userHome: home }, 'https://xm.solov.cc/v1')
    expect(inspect()).toEqual({ configured: true, model: 'claude-test', configurationSource: 'xingmang', configurationError: null })
    expect(JSON.stringify(inspect())).not.toContain('sk-private-test')
    const file = externalToolConfigPath('workbuddy', platform, { userHome: home })
    const config = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(Array.isArray(config)).toBe(true)
    fs.writeFileSync(file, JSON.stringify({ models: config, availableModels: ['different'] }), 'utf8')
    expect(inspect()).toMatchObject({ configured: false, configurationSource: 'other' })
  })

  it('inspects the effective OpenCode JSONC default and distinguishes another account site', async () => {
    const { home, target } = existingConfig('opencode', '{\n// preserved\n"model":"other/model"\n}', 'opencode.jsonc')
    await saveExternalToolConfig('opencode', platform, { userHome: home }, { model: 'deepseek-test', apiKey: 'sk-private-test', protocol: 'responses' })
    const inspect = (base = 'https://xm.solov.cc/v1') => inspectExternalToolConnection('opencode', platform, { userHome: home }, base)
    expect(inspect()).toEqual({ configured: true, model: 'deepseek-test', configurationSource: 'xingmang', configurationError: null })
    expect(inspect('https://api.solov.cc/v1')).toMatchObject({ configured: false, configurationSource: 'other' })
    const config = parse(fs.readFileSync(target, 'utf8'))
    fs.writeFileSync(target, JSON.stringify({ ...config, model: 'other/model' }), 'utf8')
    expect(inspect()).toMatchObject({ configured: false, model: null, configurationSource: 'other' })
  })

  it.each([false, true])('updates selected OpenCode connection overrides across account changes (inherited: %s)', async (inherited) => {
    const original = { provider: { xingmang: {
      options: { baseURL: 'https://old.example/v1', apiKey: 'sk-old-provider', timeout: 4321 },
      models: {
        selected: { options: { baseURL: 'https://old-model.example/v1', apiKey: 'sk-old-model', temperature: 0.2 } },
        other: { options: { baseURL: 'https://other.example/v1', apiKey: 'sk-other-model' } },
      },
    } } }
    const { home, target } = existingConfig('opencode', inherited ? '{}' : JSON.stringify(original), 'opencode.jsonc')
    const lowerPath = path.join(path.dirname(target), 'opencode.json')
    if (inherited) fs.writeFileSync(lowerPath, JSON.stringify(original), 'utf8')
    await saveExternalToolConfig('opencode', platform, { userHome: home }, { model: 'selected', apiKey: 'sk-new-account', baseUrl: 'https://relay.example/v1' })
    expect(inspectExternalToolConnection('opencode', platform, { userHome: home }, 'https://relay.example/v1', (key) => key === 'sk-new-account'))
      .toMatchObject({ configured: true, model: 'selected', configurationSource: 'xingmang' })
    const saved = parse(fs.readFileSync(target, 'utf8'))
    expect(saved.provider.xingmang.models.selected.options).toMatchObject({ baseURL: 'https://relay.example/v1', apiKey: 'sk-new-account' })
    if (inherited) expect(fs.readFileSync(lowerPath, 'utf8')).toBe(JSON.stringify(original))
    else {
      expect(saved.provider.xingmang.models.selected.options.temperature).toBe(0.2)
      expect(saved.provider.xingmang.models.other).toEqual(original.provider.xingmang.models.other)
      expect(saved.provider.xingmang.options.timeout).toBe(4321)
    }
  })

  it('preserves an existing OpenCode model key when saving without a replacement', () => {
    const original = { provider: { xingmang: { models: { selected: { options: { baseURL: 'https://old.example/v1', apiKey: 'sk-existing-model' } } } } } }
    const saved = JSON.parse(mergeExternalToolConfig('opencode', JSON.stringify(original), { model: 'selected', baseUrl: 'https://relay.example/v1' }))
    expect(saved.provider.xingmang.models.selected.options).toEqual({ baseURL: 'https://relay.example/v1', apiKey: 'sk-existing-model' })
  })

  it.each(['disabled_providers', 'enabled_providers'])('does not report OpenCode ready when %s excludes it', async (field) => {
    const home = temporaryHome()
    const result = await saveExternalToolConfig('opencode', platform, { userHome: home }, { model: 'test', apiKey: 'sk-private-test' })
    const config = JSON.parse(fs.readFileSync(result.path, 'utf8'))
    fs.writeFileSync(result.path, JSON.stringify({ ...config, [field]: field === 'disabled_providers' ? ['xingmang'] : [] }), 'utf8')
    expect(inspectExternalToolConnection('opencode', platform, { userHome: home }, 'https://xm.solov.cc/v1')).toMatchObject({ configured: false })
  })

  it.each(['opencode', 'workbuddy'] as const)('distinguishes absent and malformed %s configs without mutating files', (tool) => {
    const home = temporaryHome()
    const inspect = () => inspectExternalToolConnection(tool, platform, { userHome: home }, 'https://xm.solov.cc/v1')
    expect(inspect()).toMatchObject({ configured: false, configurationSource: 'missing' })
    expect(fs.readdirSync(home)).toEqual([])
    const file = externalToolConfigPath(tool, platform, { userHome: home })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{"secret":"sk-dont-echo", malformed}', 'utf8')
    expect(inspect()).toMatchObject({ configured: false, configurationSource: 'unknown', configurationError: expect.any(String) })
    expect(JSON.stringify(inspect())).not.toContain('sk-dont-echo')
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)])
  })

  it('treats WorkBuddy as never configured while its models.json points nowhere at either site', async () => {
    const home = temporaryHome()
    const inspect = () => inspectExternalToolConnection('workbuddy', platform, { userHome: home }, 'https://xm.solov.cc/v1')
    expect(inspect()).toMatchObject({ configurationSource: 'missing', pristine: true })
    // 文件在、只有客户自己的模型也算：自动连只加一条，不碰他的（yoyo 2026-11-18「改」）。删过星芒那条的由
    // 主进程按「这个账号替它写过」另外拦（external-client-route-service.ts）。
    const file = externalToolConfigPath('workbuddy', platform, { userHome: home })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '[]', 'utf8')
    expect(inspect()).toMatchObject({ configurationSource: 'missing', pristine: true })
    fs.writeFileSync(file, JSON.stringify({ models: [{ id: 'own-model', url: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-own' }] }), 'utf8')
    expect(inspect()).toMatchObject({ configurationSource: 'other', pristine: true })
    // 指着星芒任何一个站点（含历史账号站、直连线路）的都不算：那是星芒写过的。
    for (const url of ['https://api.solov.cc/v1/chat/completions', 'https://xm.solov.cc/v1/chat/completions']) {
      fs.writeFileSync(file, JSON.stringify({ models: [{ id: 'old', url, apiKey: 'sk-old' }] }), 'utf8')
      expect(inspect(), url).not.toHaveProperty('pristine')
    }
    fs.writeFileSync(file, '[]', 'utf8')
    await saveExternalToolConfig('workbuddy', platform, { userHome: home }, { model: 'claude-test', apiKey: 'sk-private-test' })
    expect(inspect()).not.toHaveProperty('pristine')
  })

  it('treats OpenCode as never configured only with no global config and no sign-in to another provider', () => {
    const home = temporaryHome()
    const dataHome = path.join(home, 'xdg-data')
    const inspect = (roots: { userHome: string; dataHome?: string } = { userHome: home }) => inspectExternalToolConnection('opencode', platform, roots, 'https://xm.solov.cc/v1')
    expect(inspect()).toMatchObject({ configurationSource: 'missing', pristine: true })
    // 客户在 OpenCode 里接过别家：凭据在 auth.json，配置文件一个都没有也不算从没配置过。
    const auth = openCodeAuthPath({ userHome: home })
    expect(auth).toBe(path.join(home, '.local', 'share', 'opencode', 'auth.json'))
    fs.mkdirSync(path.dirname(auth), { recursive: true })
    fs.writeFileSync(auth, '{}', 'utf8')
    expect(inspect()).not.toHaveProperty('pristine')
    // XDG_DATA_HOME 另指了位置时看那里的 auth.json。
    expect(inspect({ userHome: home, dataHome })).toMatchObject({ pristine: true })
    fs.mkdirSync(path.join(dataHome, 'opencode'), { recursive: true })
    fs.writeFileSync(path.join(dataHome, 'opencode', 'auth.json'), '{}', 'utf8')
    expect(inspect({ userHome: home, dataHome })).not.toHaveProperty('pristine')
    fs.rmSync(auth)
    // 配置文件在、只是没写默认型号的也不算：写进星芒的默认型号就换掉了客户自己在用的。
    const file = externalToolConfigPath('opencode', platform, { userHome: home })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{"theme":"dark"}', 'utf8')
    expect(inspect()).toMatchObject({ configurationSource: 'missing' })
    expect(inspect()).not.toHaveProperty('pristine')
    expect(fs.readFileSync(file, 'utf8')).toBe('{"theme":"dark"}')
  })

  it('resolves the actual global paths on Windows, macOS, and Linux', () => {
    expect(externalToolConfigPath('opencode', 'win32', roots)).toBe('C:\\Users\\test\\.config\\opencode\\opencode.json')
    expect(externalToolConfigPath('workbuddy', 'win32', roots)).toBe('C:\\Users\\test\\.workbuddy\\models.json')
    expect(externalToolConfigPath('workbuddy', 'darwin', { userHome: '/Users/test' })).toBe('/Users/test/.workbuddy/models.json')
    expect(externalToolConfigPath('opencode', 'darwin', { userHome: '/Users/test' })).toBe('/Users/test/.config/opencode/opencode.json')
    expect(externalToolConfigPath('opencode', 'linux', { userHome: '/home/test', configHome: '/tmp/xdg' })).toBe('/tmp/xdg/opencode/opencode.json')
    expect(externalToolConfigPath('workbuddy', 'linux', { userHome: '/home/test', configHome: '/tmp/xdg' })).toBe('/home/test/.workbuddy/models.json')
  })

  it('routes Claude Desktop away from CLI config files', async () => {
    const home = temporaryHome()
    await expect(saveExternalToolConfig('claudeDesktop', platform, { userHome: home })).rejects.toThrow('第三方推理网关')
    expect(fs.readdirSync(home)).toEqual([])
  })

  it('generates Tencent WorkBuddy models with a full Chat Completions endpoint', () => {
    const result = createExternalToolConfig('workbuddy', 'linux', { userHome: '/home/test' }, { apiKey: 'sk-test', model: 'deepseek-v3.2' })
    expect(JSON.parse(result.content)).toEqual([{ id: 'deepseek-v3.2', name: 'deepseek-v3.2', vendor: 'Custom', apiKey: 'sk-test', url: 'https://xm.solov.cc/v1/chat/completions', supportsToolCall: true, supportsImages: false, supportsReasoning: false, useCustomProtocol: false }])
    expect(result.supportsRelay).toBe(true)
  })

  it('updates one WorkBuddy model without dropping user model capabilities or access lists', () => {
    const existing = { custom: true, models: [
      { id: 'keep', vendor: 'Other' },
      { id: 'deepseek-v3.2', name: 'My model', apiKey: 'old', supportsToolCall: false, useCustomProtocol: true, maxInputTokens: 9000 },
    ], availableModels: ['keep'] }
    const result = JSON.parse(mergeExternalToolConfig('workbuddy', JSON.stringify(existing), { model: 'deepseek-v3.2', apiKey: 'new', baseUrl: 'https://relay.example/v1/chat/completions/' }))
    expect(result.models).toEqual([existing.models[0], { ...existing.models[1], vendor: 'Custom', apiKey: 'new', url: 'https://relay.example/v1/chat/completions', supportsImages: false, supportsReasoning: false }])
    expect(result.availableModels).toEqual(['keep', 'deepseek-v3.2'])
    expect(result.custom).toBe(true)
  })

  it.each([undefined, []])('retains unrestricted WorkBuddy availableModels=%s', (availableModels) => {
    const result = JSON.parse(mergeExternalToolConfig('workbuddy', JSON.stringify({ models: [], availableModels }), { model: 'qwen3-max' }))
    expect(result.availableModels).toEqual(availableModels)
    expect(result.models[0].id).toBe('qwen3-max')
    expect(result.models[0]).toMatchObject({ vendor: 'Custom', supportsToolCall: true, useCustomProtocol: false })
    expect(result.models[0]).toMatchObject({ supportsImages: false, supportsReasoning: false })
  })

  it('saves, backs up and detects the empty array written by WorkBuddy Desktop', async () => {
    const { home, target } = existingConfig('workbuddy', '[]\n')
    expect(target).toBe(path.join(home, '.workbuddy', 'models.json'))
    const inspect = () => inspectExternalToolConnection('workbuddy', platform, { userHome: home }, 'https://xm.solov.cc/v1')
    expect(inspect()).toMatchObject({ configured: false, model: null, configurationError: null })
    const result = await saveExternalToolConfig('workbuddy', platform, { userHome: home }, { model: 'desktop-model', apiKey: 'sk-desktop-test' })
    expect(result.path).toBe(target)
    expect(result.files).toEqual([target])
    expect(result.backups).toHaveLength(1)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe('[]\n')
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual([{
      id: 'desktop-model', name: 'desktop-model', vendor: 'Custom', apiKey: 'sk-desktop-test',
      url: 'https://xm.solov.cc/v1/chat/completions', supportsToolCall: true, supportsImages: false, supportsReasoning: false, useCustomProtocol: false,
    }])
    expect(inspect()).toEqual({ configured: true, model: 'desktop-model', configurationSource: 'xingmang', configurationError: null })
    expect(JSON.stringify(inspect())).not.toContain('sk-desktop-test')
    expect(fs.readdirSync(path.dirname(target)).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it('merges a Desktop model array by ID and preserves existing capability, protocol and unknown fields', () => {
    const existing = [
      { id: 'other', vendor: 'Other', apiKey: 'other-key', custom: { untouched: true } },
      { id: 'selected', name: 'My desktop model', vendor: 'Existing vendor', apiKey: 'old-key', url: 'https://old.example/v1/chat/completions',
        supportsToolCall: false, supportsImages: true, supportsReasoning: true, useCustomProtocol: true,
        reasoning: { mode: 'custom', budget: 1200 }, maxInputTokens: 9000, extension: { retain: 'value' } },
    ]
    const result = JSON.parse(mergeExternalToolConfig('workbuddy', JSON.stringify(existing), { model: 'selected', apiKey: 'new-key' }))
    expect(Array.isArray(result)).toBe(true)
    expect(result).toEqual([existing[0], { ...existing[1], apiKey: 'new-key', url: 'https://xm.solov.cc/v1/chat/completions' }])
    const appended = JSON.parse(mergeExternalToolConfig('workbuddy', JSON.stringify(result), { model: 'next', apiKey: 'next-key' }))
    expect(appended.slice(0, 2)).toEqual(result)
    expect(appended[2]).toMatchObject({ id: 'next', vendor: 'Custom', supportsToolCall: true, useCustomProtocol: false })
  })

  it('does not detect or migrate a model from the unrelated .codebuddy global path', async () => {
    const home = temporaryHome()
    const legacyPath = path.join(home, '.codebuddy', 'models.json')
    const original = JSON.stringify({ models: [{ id: 'legacy-only', apiKey: 'sk-legacy-test', url: 'https://xm.solov.cc/v1/chat/completions' }] })
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true })
    fs.writeFileSync(legacyPath, original, 'utf8')
    const readFile = vi.spyOn(fs, 'readFileSync')
    // 旁边那份 .codebuddy 不是 WorkBuddy 桌面版的配置，它照样算从没配置过（D7）。
    expect(inspectExternalToolConnection('workbuddy', platform, { userHome: home }, 'https://xm.solov.cc/v1')).toEqual({ configured: false, model: null, configurationSource: 'missing', configurationError: null, pristine: true })
    const saved = await saveExternalToolConfig('workbuddy', platform, { userHome: home }, { model: 'desktop-only', apiKey: 'sk-desktop-test' })
    expect(saved.path).toBe(path.join(home, '.workbuddy', 'models.json'))
    expect(saved.backups).toEqual([])
    expect(readFile.mock.calls.some(([file]) => String(file) === legacyPath)).toBe(false)
    readFile.mockRestore()
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(original)
    expect(fs.readdirSync(path.dirname(legacyPath))).toEqual(['models.json'])
    expect(JSON.parse(fs.readFileSync(saved.path, 'utf8'))).toHaveLength(1)
    expect(fs.readFileSync(saved.path, 'utf8')).not.toMatch(/legacy-only|sk-legacy-test/)
  })

  it.each([
    ['chat-completions', '@ai-sdk/openai-compatible'],
    ['responses', '@ai-sdk/openai'],
  ] as const)('generates OpenCode SDK for %s and activates the selected model', (protocol, npm) => {
    const parsed = JSON.parse(createExternalToolConfig('opencode', 'linux', { userHome: '/home/test' }, { apiKey: 'sk-test', model: 'qwen3-max', protocol }).content)
    expect(parsed.provider.xingmang.npm).toBe(npm)
    expect(parsed.provider.xingmang.options).toEqual({ baseURL: 'https://xm.solov.cc/v1', apiKey: 'sk-test' })
    expect(parsed.provider.xingmang.models['qwen3-max']).toEqual({ name: 'qwen3-max' })
    expect(parsed.model).toBe('xingmang/qwen3-max')
  })

  it('preserves OpenCode comments and unrelated fields, including selected model tuning', () => {
    const original = '{\n  // keep this user comment\n  "permission": { "bash": "ask" },\n  "provider": {\n    "other": { "name": "Other" },\n    "xingmang": { "options": { "timeout": 1234, "apiKey": "existing" }, "models": { "old": { "name": "old" }, "grok-4": { "name": "Custom label", "limit": { "context": 9000, "output": 2000 } } } }\n  },\n}\n'
    const content = mergeExternalToolConfig('opencode', original, { model: 'grok-4' })
    const merged = parse(content)
    expect(content).toContain('// keep this user comment')
    expect(content).toContain('"permission": { "bash": "ask" }')
    expect(merged.provider.other.name).toBe('Other')
    expect(merged.provider.xingmang.options).toMatchObject({ timeout: 1234, apiKey: 'existing' })
    expect(merged.provider.xingmang.models.old).toEqual({ name: 'old' })
    expect(merged.provider.xingmang.models['grok-4']).toMatchObject({ name: 'Custom label', limit: { context: 9000, output: 2000 } })
    expect(merged.model).toBe('xingmang/grok-4')
  })

  it('switches only the selected model protocol while preserving the old provider SDK', () => {
    const original = { provider: { xingmang: { npm: '@ai-sdk/openai', models: { old: { name: 'Old Responses model' }, next: { provider: { npm: '@ai-sdk/openai', api: 'https://custom.example/v1' }, options: { temperature: 0.1 } } } } } }
    const merged = JSON.parse(mergeExternalToolConfig('opencode', JSON.stringify(original), { model: 'next', protocol: 'chat-completions' }))
    expect(merged.provider.xingmang.npm).toBe('@ai-sdk/openai')
    expect(merged.provider.xingmang.models.old).toEqual(original.provider.xingmang.models.old)
    expect(merged.provider.xingmang.models.next.provider).toEqual({ npm: '@ai-sdk/openai-compatible', api: 'https://custom.example/v1' })
    expect(merged.provider.xingmang.models.next.options).toEqual({ temperature: 0.1 })
  })

  it('makes the selected OpenCode provider and model available without removing other list entries', () => {
    const original = { enabled_providers: ['other'], disabled_providers: ['xingmang', 'blocked'], provider: { xingmang: { whitelist: ['old'], blacklist: ['new', 'blocked'] } } }
    const merged = JSON.parse(mergeExternalToolConfig('opencode', JSON.stringify(original), { model: 'new' }))
    expect(merged.enabled_providers).toEqual(['other', 'xingmang'])
    expect(merged.disabled_providers).toEqual(['blocked'])
    expect(merged.provider.xingmang.whitelist).toEqual(['old', 'new'])
    expect(merged.provider.xingmang.blacklist).toEqual(['blocked'])
  })

  it('keeps SDK inference unchanged for existing models that have no provider npm', () => {
    const merged = JSON.parse(mergeExternalToolConfig('opencode', '{"provider":{"xingmang":{"models":{"old":{"name":"Old"}}}}}', { model: 'next', protocol: 'responses' }))
    expect(merged.provider.xingmang).not.toHaveProperty('npm')
    expect(merged.provider.xingmang.models.old).toEqual({ name: 'Old' })
    expect(merged.provider.xingmang.models.next.provider.npm).toBe('@ai-sdk/openai')
  })

  it.each(['workbuddy', 'opencode'] as const)('writes %s with a readable backup of the original file', async (tool) => {
    const original = '{"custom":true}\n'
    const { home, target } = existingConfig(tool, original)
    const result = await saveExternalToolConfig(tool, platform, { userHome: home }, { model: 'qwen3-max', apiKey: 'sk-test' })
    expect(result.files).toEqual([target])
    expect(result.backups).toHaveLength(1)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).custom).toBe(true)
    expect(fs.readdirSync(path.dirname(target)).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it('uses OpenCode JSONC precedence and retains inherited SDK, options, and provider lists', async () => {
    const original = '{\n  // authoritative global overrides\n  "provider": { "xingmang": { "options": { "timeout": 5000 } } },\n}\n'
    const { home, target } = existingConfig('opencode', original, 'opencode.jsonc')
    const lowerPath = path.join(path.dirname(target), 'opencode.json')
    const lower = JSON.stringify({ enabled_providers: ['other'], provider: { xingmang: { npm: '@ai-sdk/openai', models: { old: { name: 'Old' } } } } })
    fs.writeFileSync(lowerPath, lower, 'utf8')
    const saved = await saveExternalToolConfig('opencode', platform, { userHome: home }, { model: 'next', apiKey: 'sk-test', protocol: 'chat-completions' })
    expect(saved.path).toBe(target)
    expect(fs.readFileSync(lowerPath, 'utf8')).toBe(lower)
    const content = fs.readFileSync(target, 'utf8')
    const parsed = parse(content)
    expect(content).toContain('// authoritative global overrides')
    expect(parsed.provider.xingmang.options).toMatchObject({ timeout: 5000, apiKey: 'sk-test' })
    expect(parsed.provider.xingmang.models.next.provider.npm).toBe('@ai-sdk/openai-compatible')
    expect(parsed.enabled_providers).toEqual(['other', 'xingmang'])
    expect(parsed.model).toBe('xingmang/next')
    expect(fs.readFileSync(saved.backups[0], 'utf8')).toBe(original)
  })

  it('updates a legacy OpenCode config.json when it is the only existing global file', async () => {
    const { home, target } = existingConfig('opencode', '{"permission":{"bash":"ask"}}', 'config.json')
    const saved = await saveExternalToolConfig('opencode', platform, { userHome: home }, { model: 'next' })
    expect(saved.path).toBe(target)
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).permission.bash).toBe('ask')
    expect(fs.existsSync(path.join(path.dirname(target), 'opencode.json'))).toBe(false)
  })

  const invalidConfigurations: Array<[ExternalToolId, string]> = [
    ...['{broken', '', 'null', '[]', '"text"', '{"model":"a","model":"b"}'].map((value): [ExternalToolId, string] => ['opencode', value]),
    ...['{"provider":[]}', '{"provider":{"xingmang":null}}', '{"provider":{"xingmang":{"options":"bad"}}}', '{"provider":{"xingmang":{"models":[]}}}', '{"provider":{"xingmang":{"models":{"old":false}}}}', '{"enabled_providers":false}'].map((value): [ExternalToolId, string] => ['opencode', value]),
    ...['{"models":{}}', '{"models":[null]}', '{"models":[{"name":"no id"}]}', '{"models":[{"id":"dup"},{"id":"dup"}]}', '{"availableModels":"bad"}', '{/* comments are not JSON */"models":[]}', '[null]', '[{"name":"no id"}]', '[{"id":"dup"},{"id":"dup"}]'].map((value): [ExternalToolId, string] => ['workbuddy', value]),
  ]
  it.each(invalidConfigurations)('rejects malformed %s configuration without changing files: %s', async (tool, existing) => {
    const { home, target } = existingConfig(tool, existing)
    await expect(saveExternalToolConfig(tool, platform, { userHome: home })).rejects.toThrow('未执行修改')
    expect(fs.readFileSync(target, 'utf8')).toBe(existing)
    expect(fs.readdirSync(path.dirname(target))).toEqual([path.basename(target)])
  })

  it.each([
    { baseUrl: 'file:///tmp/config' }, { baseUrl: 'https://user:secret@example.com/v1' },
    { baseUrl: 'https://example.com/v1?api_key=secret' }, { model: 'bad\nmodel' },
    { apiKey: 'bad\nkey' }, { model: '' }, { protocol: 'unknown' },
  ])('rejects invalid options before creating directories: %j', async (options) => {
    const home = temporaryHome()
    await expect(saveExternalToolConfig('opencode', platform, { userHome: home }, options as ExternalToolConfigOptions)).rejects.toThrow('未执行修改')
    expect(fs.readdirSync(home)).toEqual([])
  })

  it('rejects Responses protocol for WorkBuddy before creating directories', async () => {
    const home = temporaryHome()
    await expect(saveExternalToolConfig('workbuddy', platform, { userHome: home }, { protocol: 'responses' })).rejects.toThrow('仅支持 Chat Completions')
    expect(fs.readdirSync(home)).toEqual([])
  })

  it('does not overwrite malformed lower-priority OpenCode configuration', async () => {
    const { home, target } = existingConfig('opencode', '{}', 'opencode.jsonc')
    fs.writeFileSync(path.join(path.dirname(target), 'opencode.json'), '{broken', 'utf8')
    await expect(saveExternalToolConfig('opencode', platform, { userHome: home })).rejects.toThrow('未执行修改')
    expect(fs.readFileSync(target, 'utf8')).toBe('{}')
    expect(fs.readdirSync(path.dirname(target))).toHaveLength(2)
  })

  it('refuses a hard-linked target without modifying either link', async () => {
    const { home, target } = existingConfig('workbuddy', '{}')
    const second = path.join(home, 'linked.json')
    fs.linkSync(target, second)
    await expect(saveExternalToolConfig('workbuddy', platform, { userHome: home })).rejects.toThrow('单链接普通文件')
    expect(fs.readFileSync(second, 'utf8')).toBe('{}')
    expect(fs.readdirSync(path.dirname(target))).toEqual(['models.json'])
  })

  it('refuses a directory junction before writing outside the intended config root', async () => {
    const home = temporaryHome()
    const outside = temporaryHome()
    fs.symlinkSync(outside, path.join(home, '.workbuddy'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(saveExternalToolConfig('workbuddy', platform, { userHome: home })).rejects.toThrow(/符号链接|目录联接/)
    expect(fs.readdirSync(outside)).toEqual([])
  })

  it('retains the original target and removes temporary files if atomic replacement fails', async () => {
    const { home, target } = existingConfig('opencode', '{"custom":true}')
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('simulated rename failure') })
    await expect(saveExternalToolConfig('opencode', platform, { userHome: home })).rejects.toThrow('simulated rename failure')
    expect(fs.readFileSync(target, 'utf8')).toBe('{"custom":true}')
    const files = fs.readdirSync(path.dirname(target))
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false)
    expect(files.filter((name) => name.includes('.bak'))).toHaveLength(1)
  })

  it('does not clobber concurrent changes between reading and committing the configuration', async () => {
    const { home, target } = existingConfig('workbuddy', '{}')
    await expect(saveExternalToolConfig('workbuddy', platform, { userHome: home }, {}, {
      beforeReplace() { fs.writeFileSync(target, '{"concurrent":true}', 'utf8') },
    })).rejects.toThrow('在保存前已变化')
    expect(fs.readFileSync(target, 'utf8')).toBe('{"concurrent":true}')
    expect(fs.readdirSync(path.dirname(target)).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it('does not clobber a change saved while the configuration was held', async () => {
    const { home, target } = existingConfig('workbuddy', '{}')
    const originalRename = fs.renameSync.bind(fs)
    let held = false
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!held && path.resolve(String(to)) === path.resolve(target)) {
        held = true
        fs.writeFileSync(target, '{"concurrent":true}', 'utf8')
        throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' })
      }
      originalRename(from, to)
    })

    await expect(saveExternalToolConfig('workbuddy', platform, { userHome: home }))
      .rejects.toThrow('在保存前已变化')
    expect(held).toBe(true)
    expect(fs.readFileSync(target, 'utf8')).toBe('{"concurrent":true}')
    expect(fs.readdirSync(path.dirname(target)).some((name) => name.endsWith('.tmp'))).toBe(false)
  })
})

describe('WorkBuddy domestic and overseas editions (2026-11-18)', () => {
  const xm = 'https://xm.solov.cc/v1'
  const both = (home: string) => ({ userHome: home, workBuddyEditions: ['overseas', 'domestic'] as const })

  function folder(home: string, name: '.workbuddy' | '.workbuddy-ai', content: string): string {
    const target = path.join(home, name, 'models.json')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content, 'utf8')
    return target
  }

  it('keeps writing only the domestic folder when no edition is named, as before', () => {
    expect(externalToolConfigPath('workbuddy', 'linux', { userHome: '/home/test' })).toBe('/home/test/.workbuddy/models.json')
    expect(externalToolConfigPath('workbuddy', 'linux', { userHome: '/home/test', workBuddyEditions: ['overseas'] })).toBe('/home/test/.workbuddy-ai/models.json')
    expect(externalToolConfigPath('workbuddy', 'win32', { userHome: 'C:\\Users\\test', workBuddyEditions: ['overseas'] })).toBe('C:\\Users\\test\\.workbuddy-ai\\models.json')
  })

  it.each(['create', 'save', 'route', 'key'])('rolls back both editions on a second replacement fault during %s', async (kind) => {
    const home = temporaryHome()
    const original = JSON.stringify([{ id: 'gpt-5.4', url: xm + '/chat/completions', apiKey: 'fixture-before' }])
    const domestic = path.join(home, '.workbuddy', 'models.json')
    if (kind !== 'create') folder(home, '.workbuddy', original)
    const overseas = folder(home, '.workbuddy-ai', original)
    const hooks = { beforeReplace(file: string) { if (file === overseas) throw new Error('second replacement refused') } }
    const action = kind === 'key'
      ? followExternalToolKey('workbuddy', platform, both(home), { baseUrl: xm, from: 'fixture-before', to: 'fixture-after', offered: ['gpt-5.4'] }, hooks)
      : kind === 'route'
        ? followExternalToolRoute('workbuddy', platform, both(home), { from: xm, to: 'https://xm-direct.solov.cc/v1', apiKey: 'fixture-before' }, hooks)
        : saveExternalToolConfig('workbuddy', platform, both(home), { model: 'gpt-5.4', apiKey: 'fixture-after' }, hooks)
    await expect(action).rejects.toThrow(/second replacement refused/)
    expect(fs.readFileSync(overseas, 'utf8')).toBe(original)
    if (kind === 'create') expect(fs.existsSync(domestic)).toBe(false)
    else expect(fs.readFileSync(domestic, 'utf8')).toBe(original)
    for (const file of [domestic, overseas]) expect(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it.each(['first', 'second'])('preserves a concurrent edition edit on the %s target', async (side) => {
    const home = temporaryHome()
    const domestic = folder(home, '.workbuddy', '[]')
    const overseas = folder(home, '.workbuddy-ai', '[]')
    const edited = '[{"id":"local-edit"}]'
    await expect(saveExternalToolConfig('workbuddy', platform, both(home), { apiKey: 'fixture-after', model: 'gpt-5.4' }, {
      beforeReplace(file) {
        if (file === overseas) fs.writeFileSync(side === 'first' ? domestic : overseas, edited)
      },
    })).rejects.toThrow(/变化|修改/)
    expect(fs.readFileSync(domestic, 'utf8')).toBe(side === 'first' ? edited : '[]')
    expect(fs.readFileSync(overseas, 'utf8')).toBe(side === 'second' ? edited : '[]')
  })

  it('writes each installed edition its own models.json, domestic first, each with its own backup', async () => {
    const home = temporaryHome()
    const overseas = folder(home, '.workbuddy-ai', '[{"id":"mine","url":"https://own.example/v1/chat/completions","apiKey":"sk-own"}]\n')
    const result = await saveExternalToolConfig('workbuddy', platform, both(home), { model: 'gpt-5.4', apiKey: 'sk-private-test' })
    const domestic = path.join(home, '.workbuddy', 'models.json')
    expect(result.path).toBe(domestic)
    expect(result.files).toEqual([domestic, overseas])
    expect(result.backups).toHaveLength(1)
    expect(JSON.parse(fs.readFileSync(domestic, 'utf8')).map((entry: { id: string }) => entry.id)).toEqual(['gpt-5.4'])
    expect(JSON.parse(fs.readFileSync(overseas, 'utf8')).map((entry: { id: string }) => entry.id)).toEqual(['mine', 'gpt-5.4'])
    expect(inspectExternalToolConnection('workbuddy', platform, both(home), xm)).toMatchObject({ configured: true, configurationSource: 'xingmang', model: 'gpt-5.4' })
  })

  it('says connected only when every installed edition is, and never configured only when none points at the toolbox', async () => {
    const home = temporaryHome()
    await saveExternalToolConfig('workbuddy', platform, { userHome: home }, { model: 'gpt-5.4', apiKey: 'sk-private-test' })
    expect(inspectExternalToolConnection('workbuddy', platform, both(home), xm)).toMatchObject({ configured: false, configurationSource: 'missing' })
    expect(inspectExternalToolConnection('workbuddy', platform, both(home), xm)).not.toHaveProperty('pristine')
    folder(home, '.workbuddy-ai', 'not json')
    expect(inspectExternalToolConnection('workbuddy', platform, both(home), xm)).toMatchObject({ configurationSource: 'unknown' })
    const fresh = temporaryHome()
    folder(fresh, '.workbuddy-ai', '[{"id":"mine","url":"https://own.example/v1/chat/completions","apiKey":"sk-own"}]')
    expect(inspectExternalToolConnection('workbuddy', platform, both(fresh), xm)).toMatchObject({ configured: false, configurationSource: 'other', pristine: true })
  })

  it('combines inspections the same way whatever the order', () => {
    const configured = { configured: true, model: 'a', configurationSource: 'xingmang' as const, configurationError: null }
    const missing = { configured: false, model: null, configurationSource: 'missing' as const, configurationError: null, pristine: true }
    const other = { configured: false, model: null, configurationSource: 'other' as const, configurationError: null, pristine: true }
    expect(combineWorkBuddyInspections([configured])).toBe(configured)
    expect(combineWorkBuddyInspections([configured, configured])).toBe(configured)
    expect(combineWorkBuddyInspections([missing, other])).toMatchObject({ configured: false, configurationSource: 'other', pristine: true })
    expect(combineWorkBuddyInspections([configured, missing])).toMatchObject({ configured: false, model: 'a' })
    expect(combineWorkBuddyInspections([configured, missing])).not.toHaveProperty('pristine')
  })

  it('moves the route in the edition that has the toolbox entry and skips the one that does not', async () => {
    const home = temporaryHome()
    const to = 'https://xm-direct.solov.cc/v1'
    const domestic = folder(home, '.workbuddy', `[{"id":"gpt-5.4","url":"${xm}/chat/completions","apiKey":"sk-owned"}]`)
    const untouched = '[{"id":"mine","url":"https://own.example/v1/chat/completions","apiKey":"sk-own"}]'
    const overseas = folder(home, '.workbuddy-ai', untouched)
    await followExternalToolRoute('workbuddy', platform, both(home), { from: xm, to, apiKey: 'sk-owned' })
    expect(fs.readFileSync(domestic, 'utf8')).toContain(`${to}/chat/completions`)
    expect(fs.readFileSync(overseas, 'utf8')).toBe(untouched)
    await followExternalToolKey('workbuddy', platform, both(home), { baseUrl: to, from: 'sk-owned', to: 'sk-next', offered: ['gpt-5.4'] })
    expect(fs.readFileSync(domestic, 'utf8')).toContain('sk-next')
    expect(fs.readFileSync(overseas, 'utf8')).toBe(untouched)
  })

  it.each([
    ['a model of the same name', '[{"id":"gpt-5.4","url":"https://own.example/v1/chat/completions","apiKey":"sk-own"}]'],
    ['an entry on the historical site', '[{"id":"old","url":"https://api.solov.cc/v1/chat/completions","apiKey":"sk-old"}]'],
    ['an entry on the direct line', '{"models":[{"id":"old","url":"https://xm-direct.solov.cc/v1/chat/completions","apiKey":"sk-old"}]}'],
  ])('refuses the automatic write next to %s and leaves the file alone', async (_case, content) => {
    const home = temporaryHome()
    const target = folder(home, '.workbuddy', content)
    expect(() => mergeExternalToolConfig('workbuddy', content, { model: 'gpt-5.4', apiKey: 'sk-new', automatic: true })).toThrow('这次没有自动连接')
    await expect(saveExternalToolConfig('workbuddy', platform, { userHome: home }, { model: 'gpt-5.4', apiKey: 'sk-new', automatic: true })).rejects.toThrow('这次没有自动连接')
    expect(fs.readFileSync(target, 'utf8')).toBe(content)
    // 客户自己在配置窗口里点保存照旧按型号名覆盖（旧行为）。
    expect(() => mergeExternalToolConfig('workbuddy', content, { model: 'gpt-5.4', apiKey: 'sk-new' })).not.toThrow()
  })

  it('writes a whole new list when the automatic write finds no file or no model list yet', () => {
    expect(JSON.parse(mergeExternalToolConfig('workbuddy', null, { model: 'gpt-5.4', apiKey: 'sk-new', automatic: true }))).toEqual([expect.objectContaining({ id: 'gpt-5.4', apiKey: 'sk-new' })])
    expect(JSON.parse(mergeExternalToolConfig('workbuddy', '{"theme":"dark"}', { model: 'gpt-5.4', apiKey: 'sk-new', automatic: true }))).toEqual({ theme: 'dark', models: [expect.objectContaining({ id: 'gpt-5.4' })] })
  })

  it('appends the automatic model after the customer\'s own entries and adds it to their visible list', () => {
    const content = '{\n\t"availableModels": ["mine"],\n\t"models": [ {"id":"mine",  "url":"https://own.example/v1/chat/completions","apiKey":"sk-own"} ]\n}\n'
    const merged = mergeExternalToolConfig('workbuddy', content, { model: 'gpt-5.4', apiKey: 'sk-new', automatic: true })
    expect(merged).toContain('{"id":"mine",  "url":"https://own.example/v1/chat/completions","apiKey":"sk-own"}')
    const parsed = JSON.parse(merged)
    expect(parsed.models.map((entry: { id: string }) => entry.id)).toEqual(['mine', 'gpt-5.4'])
    expect(parsed.models[1]).toMatchObject({ url: `${xm}/chat/completions`, apiKey: 'sk-new' })
    expect(parsed.availableModels).toEqual(['mine', 'gpt-5.4'])
  })
})

describe('automatic WorkBuddy connection with random inputs', () => {
  const relay = /^https?:\/\/(?:xm|api|xm-direct|api-direct)\.solov\.cc(?:[:/]|$)/i
  const entry = fc.record({
    id: fc.string({ minLength: 1, maxLength: 12 }).filter((id) => id.trim().length > 0 && id !== 'gpt-5.4'),
    url: fc.webUrl().filter((url) => !relay.test(url)),
    apiKey: fc.string({ maxLength: 20 }),
    extra: fc.option(fc.dictionary(fc.string({ minLength: 1, maxLength: 6 }).filter((key) => !['id', 'url', 'apiKey'].includes(key)), fc.oneof(fc.string(), fc.integer(), fc.boolean()), { maxKeys: 3 }), { nil: undefined }),
  })
  const customerFile = fc.record({
    entries: fc.uniqueArray(entry, { selector: (item) => item.id, maxLength: 6 }),
    objectForm: fc.boolean(),
    indent: fc.constantFrom(0, 2, 4, '\t'),
  })

  it('keeps every customer entry byte for byte and in order, adding one model at the end', () => {
    fc.assert(fc.property(customerFile, ({ entries, objectForm, indent }) => {
      const texts = entries.map(({ id, url, apiKey, extra }) => JSON.stringify({ ...extra, id, url, apiKey }))
      const separator = indent === 0 ? ',' : `,\n${typeof indent === 'number' ? ' '.repeat(indent) : indent}`
      const list = `[${texts.join(separator)}]`
      const content = objectForm ? `{"models": ${list}, "keep": true}\n` : `${list}\n`
      const merged = mergeExternalToolConfig('workbuddy', content, { model: 'gpt-5.4', apiKey: 'sk-new', automatic: true })
      let cursor = 0
      for (const text of texts) {
        const at = merged.indexOf(text, cursor)
        expect(at, text).toBeGreaterThanOrEqual(cursor)
        cursor = at + text.length
      }
      const parsed = JSON.parse(merged)
      const models = objectForm ? parsed.models : parsed
      expect(models.slice(0, entries.length)).toEqual(texts.map((text) => JSON.parse(text)))
      expect(models).toHaveLength(entries.length + 1)
      expect(models[entries.length]).toMatchObject({ id: 'gpt-5.4', apiKey: 'sk-new' })
      if (objectForm) expect(parsed.keep).toBe(true)
    }), { numRuns: 200 })
  })
})

describe('followExternalToolRoute (batch 43 A)', () => {
  const from = 'https://xm.solov.cc/v1'
  const to = 'https://xm-direct.solov.cc/v1'

  function backups(target: string): string[] {
    return fs.readdirSync(path.dirname(target)).filter((name) => name.includes('.bak.'))
  }

  // WorkBuddy 自己的对象写法、紧凑格式、带白名单：两条是星芒用这把 Key 存在旧线路上的，
  // 一条是同一个地址别的 Key，一条是同一把 Key 别的地址。
  function workBuddy(urls: [string, string]): string {
    const entry = (id: string, url: string, apiKey: string, extra = '') => `{"id":"${id}","url":"${url}","apiKey":"${apiKey}"${extra}}`
    return `{"availableModels":["claude-sonnet-4-6"],"models":[${entry('claude-sonnet-4-6', urls[0], 'sk-owned', ',"supportsImages":true')},`
      + `${entry('gpt-5.4', urls[1], 'sk-owned')},${entry('mine', `${from}/chat/completions`, 'sk-someone-else')},`
      + `${entry('elsewhere', 'https://other.example/v1/chat/completions', 'sk-owned')}]}`
  }

  it('moves every WorkBuddy entry that key saved on the old route and leaves every other byte alone', async () => {
    const original = workBuddy([`${from}/chat/completions`, `${from}/chat/completions/`])
    const { home, target } = existingConfig('workbuddy', original)
    const result = await followExternalToolRoute('workbuddy', platform, { userHome: home }, { from, to, apiKey: 'sk-owned' })

    expect(result.path).toBe(target)
    expect(fs.readFileSync(target, 'utf8')).toBe(workBuddy([`${to}/chat/completions`, `${to}/chat/completions`]))
    expect(result.backups).toHaveLength(1)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
  })

  it('moves the OpenCode provider address and the selected model override, keeping comments, SDK, model and key', async () => {
    const original = [
      '{',
      '  // 客户自己的注释',
      '  "model": "xingmang/selected",',
      '  "provider": {',
      '    "xingmang": {',
      '      "npm": "@ai-sdk/openai",',
      `      "options": { "baseURL": "${from}", "apiKey": "sk-owned", "timeout": 5000 },`,
      `      "models": { "selected": { "options": { "baseURL": "${from}/", "temperature": 0.2 } } }`,
      '    }',
      '  }',
      '}',
      '',
    ].join('\n')
    const { home, target } = existingConfig('opencode', original, 'opencode.jsonc')
    const result = await followExternalToolRoute('opencode', platform, { userHome: home }, { from, to, apiKey: 'sk-owned' })

    expect(fs.readFileSync(target, 'utf8')).toBe(original.replace(`"baseURL": "${from}"`, `"baseURL": "${to}"`).replace(`"baseURL": "${from}/"`, `"baseURL": "${to}"`))
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
    expect(inspectExternalToolConnection('opencode', platform, { userHome: home }, to)).toMatchObject({ configured: true, model: 'selected' })
  })

  it('edits the OpenCode file that sets each address and adds nothing to the customer\'s other file', async () => {
    // 星芒那段在 opencode.json；客户后来另加了 opencode.jsonc，一行写完的 provider，覆盖了这个型号的地址。
    const lower = `{\n  "model": "xingmang/selected",\n  "provider": {\n    "xingmang": {\n      "options": { "baseURL": "${from}", "apiKey": "sk-owned" },\n      "models": { "selected": {} }\n    }\n  }\n}\n`
    const upper = `{ // 客户自己的\n  "provider": { "xingmang": { "models": { "selected": { "options": { "baseURL": "${from}" } } } } }\n}`
    const { home, target } = existingConfig('opencode', upper, 'opencode.jsonc')
    const lowerPath = path.join(path.dirname(target), 'opencode.json')
    fs.writeFileSync(lowerPath, lower, 'utf8')
    const result = await followExternalToolRoute('opencode', platform, { userHome: home }, { from, to, apiKey: 'sk-owned' })

    expect(fs.readFileSync(lowerPath, 'utf8')).toBe(lower.replace(from, to))
    expect(fs.readFileSync(target, 'utf8')).toBe(upper.replace(from, to))
    expect(result.files.sort()).toEqual([lowerPath, target].sort())
    expect(inspectExternalToolConnection('opencode', platform, { userHome: home }, to)).toMatchObject({ configured: true, model: 'selected' })

    // 只有星芒那份文件定义了地址时，客户那份一个字不动。
    const second = existingConfig('opencode', '{ "share": "manual" }', 'opencode.jsonc')
    const secondLower = path.join(path.dirname(second.target), 'opencode.json')
    fs.writeFileSync(secondLower, lower, 'utf8')
    await followExternalToolRoute('opencode', platform, { userHome: second.home }, { from, to, apiKey: 'sk-owned' })
    expect(fs.readFileSync(second.target, 'utf8')).toBe('{ "share": "manual" }')
    expect(fs.readFileSync(secondLower, 'utf8')).toBe(lower.replace(from, to))
  })

  it.each<[string, ExternalToolId, string]>([
    ['WorkBuddy has no entry left with that key', 'workbuddy', workBuddy([`${from}/chat/completions`, `${from}/chat/completions`]).replaceAll('sk-owned', 'sk-hand-edited')],
    ['WorkBuddy already uses the new route', 'workbuddy', workBuddy([`${to}/chat/completions`, `${to}/chat/completions`])],
    ['OpenCode uses another key', 'opencode', JSON.stringify({ model: 'xingmang/selected', provider: { xingmang: { options: { baseURL: from, apiKey: 'sk-hand-edited' }, models: { selected: {} } } } })],
    ['the selected OpenCode model points elsewhere', 'opencode', JSON.stringify({ model: 'xingmang/selected', provider: { xingmang: { options: { baseURL: from, apiKey: 'sk-owned' }, models: { selected: { options: { baseURL: 'https://other.example/v1' } } } } } })],
    ['OpenCode now uses another provider', 'opencode', JSON.stringify({ model: 'other/model', provider: { xingmang: { options: { baseURL: from, apiKey: 'sk-owned' }, models: { selected: {} } } } })],
  ])('writes nothing when %s', async (_case, tool, original) => {
    const { home, target } = existingConfig(tool, original, tool === 'opencode' ? 'opencode.jsonc' : undefined)
    await expect(followExternalToolRoute(tool, platform, { userHome: home }, { from, to, apiKey: 'sk-owned' })).rejects.toThrow('在换线路前已变化')
    expect(fs.readFileSync(target, 'utf8')).toBe(original)
    expect(backups(target)).toEqual([])
  })

  it('does not clobber a change made between reading and replacing the configuration', async () => {
    const original = workBuddy([`${from}/chat/completions`, `${from}/chat/completions`])
    const { home, target } = existingConfig('workbuddy', original)
    await expect(followExternalToolRoute('workbuddy', platform, { userHome: home }, { from, to, apiKey: 'sk-owned' }, {
      beforeReplace() { fs.writeFileSync(target, '[]', 'utf8') },
    })).rejects.toThrow('在保存前已变化')
    expect(fs.readFileSync(target, 'utf8')).toBe('[]')
  })
})

describe('followExternalToolKey (#1113)', () => {
  const baseUrl = 'https://xm-direct.solov.cc/v1'
  const change = { baseUrl, from: 'sk-old', to: 'sk-new', offered: ['gpt-5.4', 'claude-sonnet-4-6'] }

  function backups(target: string): string[] {
    return fs.readdirSync(path.dirname(target)).filter((name) => name.includes('.bak.'))
  }

  // 两条是星芒用旧 Key 存在这个地址上的，一条是同一个地址别的 Key，一条是同一把 Key 别的地址。
  function workBuddy(keys: [string, string]): string {
    const entry = (id: string, url: string, apiKey: string, extra = '') => `{"id":"${id}","url":"${url}","apiKey":"${apiKey}"${extra}}`
    return `{"availableModels":["gpt-5.4"],"models":[${entry('gpt-5.4', `${baseUrl}/chat/completions`, keys[0], ',"supportsImages":true')},`
      + `${entry('claude-sonnet-4-6', `${baseUrl}/chat/completions/`, keys[1])},${entry('mine', `${baseUrl}/chat/completions`, 'sk-someone-else')},`
      + `${entry('elsewhere', 'https://other.example/v1/chat/completions', 'sk-old')}]}`
  }

  it('changes the key of every WorkBuddy entry saved with the old key on that address and nothing else', async () => {
    const original = workBuddy(['sk-old', 'sk-old'])
    const { home, target } = existingConfig('workbuddy', original)
    const result = await followExternalToolKey('workbuddy', platform, { userHome: home }, change)

    expect(fs.readFileSync(target, 'utf8')).toBe(workBuddy(['sk-new', 'sk-new']))
    expect(result.backups).toHaveLength(1)
    expect(result.unsupportedModels).toEqual([])
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
  })

  it('leaves a WorkBuddy entry on the old key when the new key does not offer its model', async () => {
    const original = workBuddy(['sk-old', 'sk-old'])
    const { home, target } = existingConfig('workbuddy', original)
    const result = await followExternalToolKey('workbuddy', platform, { userHome: home }, { ...change, offered: ['gpt-5.4'] })

    expect(fs.readFileSync(target, 'utf8')).toBe(workBuddy(['sk-new', 'sk-old']))
    expect(result.unsupportedModels).toEqual(['claude-sonnet-4-6'])
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
  })

  it('writes nothing when the new key offers none of the WorkBuddy models saved with the old key', async () => {
    const original = workBuddy(['sk-old', 'sk-old'])
    const { home, target } = existingConfig('workbuddy', original)
    await expect(followExternalToolKey('workbuddy', platform, { userHome: home }, { ...change, offered: ['mine', 'elsewhere'] }))
      .rejects.toThrow('型号新密钥都不支持')
    expect(fs.readFileSync(target, 'utf8')).toBe(original)
    expect(backups(target)).toEqual([])
  })

  it('changes the OpenCode key where it is set, keeping comments, address, SDK and model', async () => {
    const original = [
      '{',
      '  // 客户自己的注释',
      '  "model": "xingmang/selected",',
      '  "provider": {',
      '    "xingmang": {',
      '      "npm": "@ai-sdk/openai",',
      `      "options": { "baseURL": "${baseUrl}/", "apiKey": "sk-old", "timeout": 5000 },`,
      '      "models": { "selected": { "options": { "apiKey": "sk-old", "temperature": 0.2 } }, "other": { "options": { "apiKey": "sk-mine" } } }',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n')
    const { home, target } = existingConfig('opencode', original, 'opencode.jsonc')
    const result = await followExternalToolKey('opencode', platform, { userHome: home }, change)

    expect(fs.readFileSync(target, 'utf8')).toBe(original.replaceAll('"apiKey": "sk-old"', '"apiKey": "sk-new"'))
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(original)
    expect(resolveExternalToolProbeCredential('opencode', platform, { userHome: home }, baseUrl)).toEqual({ apiKey: 'sk-new', model: 'selected' })
  })

  it('edits the OpenCode file that sets the key and adds nothing to the customer\'s other file', async () => {
    const lower = `{\n  "model": "xingmang/selected",\n  "provider": {\n    "xingmang": {\n      "options": { "baseURL": "${baseUrl}", "apiKey": "sk-old" },\n      "models": { "selected": {} }\n    }\n  }\n}\n`
    const { home, target } = existingConfig('opencode', '{ "share": "manual" }', 'opencode.jsonc')
    const lowerPath = path.join(path.dirname(target), 'opencode.json')
    fs.writeFileSync(lowerPath, lower, 'utf8')
    const result = await followExternalToolKey('opencode', platform, { userHome: home }, change)

    expect(result.files).toEqual([lowerPath])
    expect(fs.readFileSync(lowerPath, 'utf8')).toBe(lower.replace('sk-old', 'sk-new'))
    expect(fs.readFileSync(target, 'utf8')).toBe('{ "share": "manual" }')
  })

  it.each<[string, ExternalToolId, string]>([
    ['WorkBuddy has no entry left with the old key', 'workbuddy', workBuddy(['sk-hand-edited', 'sk-hand-edited']).replace('"sk-old"', '"sk-gone"')],
    ['OpenCode uses another key', 'opencode', JSON.stringify({ model: 'xingmang/selected', provider: { xingmang: { options: { baseURL: baseUrl, apiKey: 'sk-hand-edited' }, models: { selected: {} } } } })],
    ['the selected OpenCode model overrides the key', 'opencode', JSON.stringify({ model: 'xingmang/selected', provider: { xingmang: { options: { baseURL: baseUrl, apiKey: 'sk-old' }, models: { selected: { options: { apiKey: 'sk-mine' } } } } } })],
    ['OpenCode now points elsewhere', 'opencode', JSON.stringify({ model: 'xingmang/selected', provider: { xingmang: { options: { baseURL: 'https://other.example/v1', apiKey: 'sk-old' }, models: { selected: {} } } } })],
  ])('writes nothing when %s', async (_case, tool, original) => {
    const { home, target } = existingConfig(tool, original, tool === 'opencode' ? 'opencode.jsonc' : undefined)
    await expect(followExternalToolKey(tool, platform, { userHome: home }, change)).rejects.toThrow('在换密钥前已变化')
    expect(fs.readFileSync(target, 'utf8')).toBe(original)
    expect(backups(target)).toEqual([])
  })

  it('refuses an unusable replacement key without touching the file', async () => {
    const original = workBuddy(['sk-old', 'sk-old'])
    const { home, target } = existingConfig('workbuddy', original)
    await expect(followExternalToolKey('workbuddy', platform, { userHome: home }, { ...change, to: 'sk-bad\nkey' })).rejects.toThrow('apiKey必须是非空单行字符串')
    expect(fs.readFileSync(target, 'utf8')).toBe(original)
  })

  it('does not clobber a change made between reading and replacing the configuration', async () => {
    const { home, target } = existingConfig('workbuddy', workBuddy(['sk-old', 'sk-old']))
    await expect(followExternalToolKey('workbuddy', platform, { userHome: home }, change, {
      beforeReplace() { fs.writeFileSync(target, '[]', 'utf8') },
    })).rejects.toThrow('在保存前已变化')
    expect(fs.readFileSync(target, 'utf8')).toBe('[]')
  })
})
