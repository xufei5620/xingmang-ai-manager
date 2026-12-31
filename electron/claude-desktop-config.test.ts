import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildClaudeDesktopGatewayConfig, createClaudeDesktopConfigService, legacyClaudeDesktopSelectedModel,
  type ClaudeDesktopGatewayInput, type ClaudeDesktopConfigOptions,
} from './claude-desktop-config'
import { commitClaudeDesktopFiles } from './claude-desktop-local-transaction'
import { claudeDesktopStartupCheckModel } from './claude-desktop-models'

// Pass-through: every save still commits for real; the recorded calls show which files each
// write checked for outside edits and what it saw in them.
vi.mock('./claude-desktop-local-transaction', async (importOriginal) => {
  const original = await importOriginal<typeof import('./claude-desktop-local-transaction')>()
  return { ...original, commitClaudeDesktopFiles: vi.fn(original.commitClaudeDesktopFiles) }
})
const commit = vi.mocked(commitClaudeDesktopFiles)

const temporaryDirectories: string[] = []
const input: ClaudeDesktopGatewayInput = {
  baseUrl: 'https://xm.solov.cc', apiKey: 'sk-main-process-only', authScheme: 'x-api-key', models: ['claude-opus-5'],
}
const otherId = '00000000-0000-4000-8000-000000000001'

function write(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}
function read(filePath: string): Record<string, unknown> { return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown> }
function fixture(overrides: Partial<ClaudeDesktopConfigOptions> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-claude-desktop-'))
  temporaryDirectories.push(directory)
  const dataDirectory = path.join(directory, 'toolbox')
  const profileDirectory = path.join(directory, 'local', 'Claude-3p')
  const developerDirectory = path.join(directory, 'roaming', 'Claude')
  const options = { dataDirectory, profileDirectory, developerDirectories: [developerDirectory], ...overrides }
  return {
    directory, dataDirectory, profileDirectory, developerDirectory, options,
    metadataPath: path.join(profileDirectory, 'configLibrary', '_meta.json'),
    configPath: path.join(profileDirectory, 'claude_desktop_config.json'),
    service: createClaudeDesktopConfigService(options),
  }
}
function markerPath(f: ReturnType<typeof fixture>): string {
  const directory = path.join(f.dataDirectory, 'external-clients', 'claude-desktop')
  return path.join(directory, fs.readdirSync(directory).find((file) => file.endsWith('.json'))!)
}
// 0.2.12 写的那串是字符串（选中的在前）；现在保存好几个型号写的是 { name } 对象，所以先存一个、再照当年的样子改回去。
async function saveLegacyList(f: ReturnType<typeof fixture>, models: readonly string[], overrides: Partial<ClaudeDesktopGatewayInput> = {}) {
  const saved = await f.service.saveGateway({ ...input, ...overrides, models: [models[0]] })
  write(saved.path, { ...read(saved.path), inferenceModels: models })
  return saved
}
function snapshot(files: readonly string[]): Map<string, string> {
  return new Map(files.map((file) => [file, fs.readFileSync(file, 'utf8')]))
}
function expectSnapshot(previous: ReadonlyMap<string, string>): void {
  for (const [file, content] of previous) expect(fs.readFileSync(file, 'utf8'), file).toBe(content)
}
// What a rename reports on Windows while a scanner or the indexer holds the file.
function heldError(code: 'EPERM' | 'EBUSY'): NodeJS.ErrnoException {
  const message = code === 'EPERM' ? 'EPERM: operation not permitted, rename' : 'EBUSY: resource busy or locked, rename'
  return Object.assign(new Error(message), { code })
}
function expectNoStagedFiles(f: ReturnType<typeof fixture>): void {
  for (const directory of [f.profileDirectory, path.dirname(f.metadataPath), f.developerDirectory]) {
    expect(fs.readdirSync(directory).filter((file) => file.endsWith('.tmp')), directory).toEqual([])
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('Claude Desktop in-app third-party configuration', () => {
  it('reports never configured only while neither its official nor its third-party data folder exists', async () => {
    const f = fixture()
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configurationSource: 'missing', pristine: true })
    // 打开过一次就有官方那个目录：它开在官方登录页，看不出客户有没有用自己的 Claude 账号登上，不再算（D7）。
    fs.mkdirSync(f.developerDirectory, { recursive: true })
    const opened = await f.service.inspectConnection(input.baseUrl)
    expect(opened).toMatchObject({ configurationSource: 'missing' })
    expect(opened).not.toHaveProperty('pristine')
    fs.rmSync(f.developerDirectory, { recursive: true })
    fs.mkdirSync(f.profileDirectory, { recursive: true })
    expect(await f.service.inspectConnection(input.baseUrl)).not.toHaveProperty('pristine')
    fs.rmSync(f.profileDirectory, { recursive: true })
    await f.service.saveGateway(input)
    expect(await f.service.inspectConnection(input.baseUrl)).not.toHaveProperty('pristine')
  })

  it('saves the native library, deployment mode and developer settings without exposing credentials', async () => {
    const f = fixture()
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'missing' })
    const result = await f.service.saveGateway(input)
    expect(result).toMatchObject({ mode: 'local', restartRequired: true, connectionVerified: false, backups: [] })
    expect(result.path).toContain(path.join('Claude-3p', 'configLibrary'))
    expect(read(result.path)).toEqual(buildClaudeDesktopGatewayConfig(input))
    const id = path.basename(result.path, '.json')
    expect(read(f.metadataPath)).toEqual({ appliedId: id, entries: [{ id, name: '星芒 AI' }] })
    expect(read(f.configPath)).toEqual({ deploymentMode: '3p' })
    for (const directory of [f.profileDirectory, f.developerDirectory]) expect(read(path.join(directory, 'developer_settings.json'))).toEqual({ allowDevTools: true })
    expect(read(markerPath(f))).toMatchObject({ version: 1, id })
    const status = await f.service.inspectConnection(input.baseUrl)
    expect(status).toEqual({ configured: true, configurationReady: true, model: 'claude-opus-5', configurationSource: 'xingmang', configurationError: null })
    expect(JSON.stringify({ result, status })).not.toContain(input.apiKey)
  })

  it('preserves user profiles, metadata and settings while applying a separate toolbox profile', async () => {
    const f = fixture()
    const otherPath = path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`)
    write(otherPath, { privateSetting: 'keep', inferenceGatewayApiKey: 'user-private-key' })
    write(f.metadataPath, { entries: [{ id: otherId, name: 'Existing Gateway', custom: 17 }], appliedId: otherId, hybridPointer: { id: otherId }, custom: 'keep' })
    write(f.configPath, { deploymentMode: '1p', mcpServers: { example: { command: 'example' } }, preferences: { theme: 'dark' } })
    write(path.join(f.developerDirectory, 'developer_settings.json'), { allowDevTools: false, other: true })
    const previous = snapshot([f.metadataPath, f.configPath, path.join(f.developerDirectory, 'developer_settings.json')])
    const otherBefore = fs.readFileSync(otherPath, 'utf8')
    const result = await f.service.saveGateway(input)
    expect(result.path).not.toBe(otherPath)
    expect(fs.readFileSync(otherPath, 'utf8')).toBe(otherBefore)
    expect(read(f.metadataPath)).toMatchObject({ custom: 'keep', entries: [{ id: otherId, name: 'Existing Gateway', custom: 17 }, { name: '星芒 AI' }] })
    expect(read(f.metadataPath)).not.toHaveProperty('hybridPointer')
    expect(read(f.configPath)).toMatchObject({ deploymentMode: '3p', mcpServers: { example: { command: 'example' } }, preferences: { theme: 'dark' } })
    expect(read(path.join(f.developerDirectory, 'developer_settings.json'))).toEqual({ allowDevTools: true, other: true })
    expect(result.backups).toHaveLength(3)
    for (const [file, content] of previous) expect(fs.readFileSync(result.backups.find((backup) => backup.startsWith(`${file}.bak.`))!, 'utf8')).toBe(content)
  })

  it('reuses the toolbox profile and keeps its custom settings on subsequent saves', async () => {
    const f = fixture()
    const first = await f.service.saveGateway(input)
    write(first.path, { ...read(first.path), custom: { preserved: true }, inferenceGatewayAuthScheme: 'bearer' })
    const old = fs.readFileSync(first.path, 'utf8')
    const next = await f.service.saveGateway({ ...input, apiKey: 'sk-replacement', models: ['custom/opus'] })
    expect(next.path).toBe(first.path)
    expect(read(next.path)).toMatchObject({ inferenceGatewayApiKey: 'sk-replacement', inferenceGatewayAuthScheme: 'x-api-key', inferenceModels: ['custom/opus'], custom: { preserved: true } })
    expect(read(f.metadataPath).entries).toHaveLength(1)
    expect(next.backups).toHaveLength(1)
    expect(fs.readFileSync(next.backups[0], 'utf8')).toBe(old)
    expect(JSON.stringify(next)).not.toContain('sk-replacement')
    const identical = await f.service.saveGateway({ ...input, apiKey: 'sk-replacement', models: ['custom/opus'] })
    expect(identical.backups).toEqual([])
  })

  it('matches site and active account and reads object model entries', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(result.path, { ...read(result.path), inferenceModels: [{ name: 'routed/opus', displayName: 'Opus' }] })
    expect(await f.service.inspectConnection(`${input.baseUrl}/`, (key) => key === input.apiKey)).toMatchObject({ configured: true, configurationReady: true, model: 'routed/opus' })
    expect(await f.service.inspectConnection('https://another.example')).toMatchObject({ configured: false, configurationReady: true, configurationSource: 'other' })
    expect(await f.service.inspectConnection(input.baseUrl, () => false)).toMatchObject({ configured: false, configurationReady: true, configurationSource: 'other' })
  })

  it('does not claim manually applied profiles belong to the toolbox without account evidence', async () => {
    const f = fixture()
    write(f.configPath, { deploymentMode: '3p' })
    write(f.metadataPath, { appliedId: otherId, entries: [{ id: otherId, name: 'Manual' }] })
    write(path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`), buildClaudeDesktopGatewayConfig(input))
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: true, configurationSource: 'other' })
    expect(await f.service.inspectConnection(input.baseUrl, (key) => key === input.apiKey)).toMatchObject({ configured: true, configurationReady: true, configurationSource: 'xingmang' })
  })

  it('recognizes a manual Default profile with native model discovery and default authentication without changing it', async () => {
    const f = fixture()
    write(f.metadataPath, { appliedId: otherId, entries: [{ id: otherId, name: 'Default' }] })
    const gatewayPath = path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`)
    write(gatewayPath, { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: input.baseUrl, inferenceGatewayApiKey: input.apiKey })
    const previous = snapshot([f.metadataPath, gatewayPath])
    const status = await f.service.inspectConnection(input.baseUrl)
    expect(status).toEqual({ configured: false, configurationReady: true, model: null, configurationSource: 'other', configurationError: null })
    expect(await f.service.inspectConnection(input.baseUrl, (key) => key === input.apiKey)).toMatchObject({ configured: true, configurationReady: true, model: null, configurationSource: 'xingmang' })
    expect(await f.service.inspectConnection(input.baseUrl, () => false)).toMatchObject({ configured: false, configurationReady: true, configurationSource: 'other' })
    expect(JSON.stringify(status)).not.toContain(input.apiKey)
    expectSnapshot(previous)
    expect(fs.existsSync(f.dataDirectory)).toBe(false)
    expect(fs.existsSync(f.configPath)).toBe(false)
  })

  it.each(['1p', 'invalid-mode'])('does not report a gateway as ready when deployment mode is %s', async (deploymentMode) => {
    const f = fixture()
    await f.service.saveGateway(input)
    write(f.configPath, { deploymentMode })
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'other' })
  })

  it('recognizes the official defaults for deployment mode and static key credentials', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(f.configPath, {})
    const config = read(result.path)
    delete config.inferenceCredentialKind
    write(result.path, config)
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: true, configurationReady: true, configurationSource: 'xingmang' })
  })

  it('reports a native empty default profile as missing configuration', async () => {
    const f = fixture()
    write(f.metadataPath, { appliedId: otherId, entries: [{ id: otherId, name: 'Default' }] })
    write(path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`), {})
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'missing' })
    write(f.metadataPath, { ...read(f.metadataPath), hybridPointer: { orgUuid: otherId } })
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'other' })
  })

  it.each([{ bootstrapUrl: 'https://bootstrap.example' }, { selfHostedUrl: 'https://self-hosted.example' }, { selfHosted: true }])('does not report bootstrap or self-hosted profiles as static configuration', async (dynamic) => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(result.path, { ...read(result.path), ...dynamic })
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'other' })
  })

  it('ignores disabled bootstrap and removes stale dynamic settings only from the owned profile on save', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(result.path, { ...read(result.path), bootstrapUrl: 'https://bootstrap.example', bootstrapEnabled: false, inferenceApiKeyHelper: '/private/helper', inferenceGatewayOidcClientId: 'old', selfHosted: false, custom: true })
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: true, configurationReady: true })
    await f.service.saveGateway(input)
    expect(read(result.path)).toEqual({ ...buildClaudeDesktopGatewayConfig(input), custom: true })
  })

  it.each(['helper', 'oidc', 'bootstrap'])('does not report dynamic %s credentials as static configuration', async (inferenceCredentialKind) => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(result.path, { ...read(result.path), inferenceCredentialKind })
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'other' })
  })

  it('does not report a hybrid configuration as the applied static profile', async () => {
    const f = fixture()
    await f.service.saveGateway(input)
    write(f.metadataPath, { ...read(f.metadataPath), hybridPointer: { provider: 'bootstrap' } })
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'other' })
  })

  it.each([
    { inferenceGatewayBaseUrl: undefined },
    { inferenceGatewayBaseUrl: '' },
    { inferenceGatewayBaseUrl: 'not-a-url' },
    { inferenceGatewayBaseUrl: 'http://gateway.example' },
    { inferenceGatewayBaseUrl: 'https://user:password@gateway.example' },
    { inferenceGatewayBaseUrl: 'https://gateway.example?key=secret' },
    { inferenceGatewayBaseUrl: 'https://gateway.example/#secret' },
    { inferenceGatewayBaseUrl: 'https://gateway.example\n/path' },
    { inferenceGatewayBaseUrl: 'file:///tmp/gateway' },
    { inferenceGatewayApiKey: undefined },
    { inferenceGatewayApiKey: '' },
    { inferenceGatewayApiKey: '  ' },
    { inferenceGatewayApiKey: 'sk-secret\nheader' },
    { inferenceGatewayAuthScheme: 'invalid' },
    { inferenceProvider: 'bedrock' },
    { inferenceModels: [{ id: 'invalid-model-field' }] },
  ])('does not report incomplete or invalid gateway settings as ready', async (patch) => {
    const f = fixture()
    write(f.metadataPath, { appliedId: otherId, entries: [{ id: otherId, name: 'Default' }] })
    const gatewayPath = path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`)
    write(gatewayPath, { ...buildClaudeDesktopGatewayConfig(input), ...patch })
    const previous = snapshot([f.metadataPath, gatewayPath])
    expect(await f.service.inspectConnection(input.baseUrl, () => true)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'other' })
    expectSnapshot(previous)
  })

  it('keeps the documented flat gateway keys and exact model IDs', () => {
    expect(buildClaudeDesktopGatewayConfig({ ...input, models: ['alias/sonnet', 'alias/sonnet'] })).toEqual({
      inferenceProvider: 'gateway', inferenceGatewayBaseUrl: input.baseUrl, inferenceGatewayApiKey: input.apiKey,
      inferenceGatewayAuthScheme: 'x-api-key', inferenceCredentialKind: 'static', inferenceModels: ['alias/sonnet'],
    })
    expect(buildClaudeDesktopGatewayConfig({ ...input, baseUrl: 'https://gateway.example/v1', models: undefined, authScheme: undefined })).toMatchObject({ inferenceGatewayBaseUrl: 'https://gateway.example/v1', inferenceGatewayAuthScheme: 'bearer' })
    expect(buildClaudeDesktopGatewayConfig({ ...input, baseUrl: 'http://127.0.0.1:4000' }).inferenceGatewayBaseUrl).toBe('http://127.0.0.1:4000')
    expect(() => buildClaudeDesktopGatewayConfig({ ...input, apiKey: 'secret\nheader' })).toThrow('API Key')
    expect(() => buildClaudeDesktopGatewayConfig({ ...input, models: ['alias\nmodel'] })).toThrow('模型 ID')
  })

  it('writes several models as name objects with the picked one first and one model as a plain string', () => {
    expect(buildClaudeDesktopGatewayConfig({ ...input, models: ['claude-opus-5-5', 'claude-sonnet-5', 'claude-opus-5-5', 'claude-haiku-4-5'] }).inferenceModels)
      .toEqual([{ name: 'claude-opus-5-5' }, { name: 'claude-sonnet-5' }, { name: 'claude-haiku-4-5' }])
    expect(buildClaudeDesktopGatewayConfig({ ...input, models: ['claude-opus-5-5'] }).inferenceModels).toEqual(['claude-opus-5-5'])
    expect(buildClaudeDesktopGatewayConfig({ ...input, models: [] })).not.toHaveProperty('inferenceModels')
  })

  it('reads a saved multi-model list back with the first entry as the model and hands the check the model Claude Desktop probes at launch', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-4-5'] })
    expect(read(saved.path).inferenceModels).toEqual([{ name: 'claude-opus-5-5' }, { name: 'claude-sonnet-5' }, { name: 'claude-haiku-4-5' }])
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: true, configurationReady: true, model: 'claude-opus-5-5' })
    expect(await f.service.inspectConnection(input.baseUrl)).not.toHaveProperty('models')
    expect(await f.service.inspectGatewayCredential(input.baseUrl)).toEqual({ apiKey: input.apiKey, model: 'claude-opus-5-5', startupCheckModel: 'claude-haiku-4-5' })
    expect(await f.service.inspectOwnedRoute()).toEqual({ baseUrl: input.baseUrl, apiKey: input.apiKey, model: 'claude-opus-5-5' })

    await f.service.saveGateway(input)
    expect(read(saved.path).inferenceModels).toEqual(['claude-opus-5'])
    expect(await f.service.inspectGatewayCredential(input.baseUrl)).toEqual({ apiKey: input.apiKey, model: 'claude-opus-5', startupCheckModel: 'claude-opus-5' })
  })

  it.each(['http://example.com', 'https://user:password@example.com', 'https://example.com?key=secret', 'file:///tmp/gateway', 'https://example.com/#secret'])('rejects unsafe gateway address %s before side effects', async (baseUrl) => {
    const assertUnmanaged = vi.fn(async () => undefined)
    const f = fixture({ assertUnmanaged })
    await expect(f.service.saveGateway({ ...input, baseUrl })).rejects.toThrow('配置')
    expect(assertUnmanaged).not.toHaveBeenCalled()
    expect(fs.readdirSync(f.directory)).toEqual([])
  })

  it.each([
    '{"entries":[],"entries":[]}',
    '{"entries":[],"appliedId":"../outside"}',
    '{"entries":[{"id":"../outside","name":"unsafe"}]}',
    JSON.stringify({ entries: [{ id: otherId, name: 'one' }, { id: otherId, name: 'two' }] }),
    JSON.stringify({ entries: [], appliedId: otherId }),
    '{"entries":[],}',
    '{"entries":[] /* comment */}',
    '[]',
  ])('rejects malformed or ambiguous library metadata without overwriting it', async (content) => {
    const f = fixture()
    fs.mkdirSync(path.dirname(f.metadataPath), { recursive: true })
    fs.writeFileSync(f.metadataPath, content, 'utf8')
    await expect(f.service.saveGateway(input)).rejects.toThrow('配置')
    expect(fs.readFileSync(f.metadataPath, 'utf8')).toBe(content)
    expect(fs.existsSync(f.configPath)).toBe(false)
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'unknown' })
  })

  it('rejects malformed settings before creating the gateway and redacts parser failures', async () => {
    const f = fixture()
    fs.mkdirSync(f.profileDirectory, { recursive: true })
    fs.writeFileSync(f.configPath, '{"inferenceGatewayApiKey":"sk-do-not-echo",oops}', 'utf8')
    let message = ''
    try { await f.service.saveGateway(input) } catch (error) { message = (error as Error).message }
    expect(message).toContain('有效 JSON')
    expect(message).not.toContain('sk-do-not-echo')
    expect(fs.existsSync(path.dirname(f.metadataPath))).toBe(false)
  })

  it('rejects oversized JSON and invalid ownership records', async () => {
    const f = fixture()
    await f.service.saveGateway(input)
    const marker = markerPath(f)
    write(marker, { ...read(marker), id: '../outside' })
    await expect(f.service.saveGateway(input)).rejects.toThrow('归属记录无效')
    fs.writeFileSync(f.metadataPath, ' '.repeat(512 * 1024 + 1), 'utf8')
    await expect(f.service.saveGateway(input)).rejects.toThrow('安全上限')
  })

  it('stops when a policy appears after reads and leaves all files unchanged', async () => {
    const guard = vi.fn(async () => undefined)
    const f = fixture({ assertUnmanaged: guard })
    const result = await f.service.saveGateway(input)
    const previous = snapshot(result.files)
    guard.mockReset().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('存在管理策略'))
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-new' })).rejects.toThrow('管理策略')
    expectSnapshot(previous)
    guard.mockRejectedValue(new Error('policy sk-do-not-echo'))
    const status = await f.service.inspectConnection(input.baseUrl)
    expect(status).toMatchObject({ configured: false, configurationReady: false, configurationSource: 'unknown' })
    expect(JSON.stringify(status)).not.toContain('sk-do-not-echo')
  })

  it.each([1, 2])('checks account changes after asynchronous guard %s', async (guardIndex) => {
    let active = true
    let calls = 0
    const f = fixture({
      assertBeforeWrite: () => { if (!active) throw new Error('sk-do-not-echo') },
      assertUnmanaged: async () => { if (++calls === guardIndex) active = false },
    })
    await expect(f.service.saveGateway(input)).rejects.toThrow('账号已切换')
    expect(fs.readdirSync(f.directory)).toEqual([])
  })

  it('rejects a configuration edited during the final policy check', async () => {
    const guard = vi.fn(async () => undefined)
    const f = fixture({ assertUnmanaged: guard })
    const result = await f.service.saveGateway(input)
    const gatewayBefore = fs.readFileSync(result.path, 'utf8')
    guard.mockReset().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { write(f.configPath, { deploymentMode: '1p', concurrent: true }) })
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-new' })).rejects.toThrow('未完成')
    expect(read(f.configPath)).toEqual({ deploymentMode: '1p', concurrent: true })
    expect(fs.readFileSync(result.path, 'utf8')).toBe(gatewayBefore)
  })

  // 已知20：每次保存都给改到的文件留一份带旧 Key 的 .bak，以前从来不清。
  it('keeps the five newest backups of each saved file and leaves backups it did not name alone', async () => {
    const f = fixture()
    const first = await f.service.saveGateway(input)
    const directory = path.dirname(first.path)
    const name = path.basename(first.path)
    const seeded = Array.from({ length: 6 }, (_, index) => {
      const file = path.join(directory, `${name}.bak.00000000-0000-4000-8000-00000000000${index}`)
      fs.writeFileSync(file, `old ${index}`)
      // Oldest first: index 0 is the backup from long ago.
      fs.utimesSync(file, new Date(2026, 0, index + 1), new Date(2026, 0, index + 1))
      return file
    })
    // Someone's own copy, another file's backup and a directory that only looks like one.
    const manual = path.join(directory, `${name}.bak.manual`)
    const otherFile = path.join(directory, `${otherId}.json.bak.00000000-0000-4000-8000-000000000009`)
    const lookalike = path.join(directory, `${name}.bak.00000000-0000-4000-8000-000000000008`)
    fs.writeFileSync(manual, 'manual')
    fs.writeFileSync(otherFile, 'other')
    fs.mkdirSync(lookalike)
    fs.utimesSync(lookalike, new Date(2025, 0, 1), new Date(2025, 0, 1))
    const before = fs.readFileSync(first.path, 'utf8')

    const next = await f.service.saveGateway({ ...input, apiKey: 'sk-replacement' })
    expect(next.backups).toHaveLength(1)
    expect(fs.readFileSync(next.backups[0], 'utf8')).toBe(before)
    expect(seeded.map((file) => fs.existsSync(file))).toEqual([false, false, true, true, true, true])
    for (const kept of [manual, otherFile, lookalike]) expect(fs.existsSync(kept), kept).toBe(true)

    // Saves keep coming: five backups of the profile stay, the newest five.
    const backups = [next.backups[0]]
    for (const apiKey of ['sk-third', 'sk-fourth', 'sk-fifth', 'sk-sixth', 'sk-seventh']) {
      backups.push(...(await f.service.saveGateway({ ...input, apiKey })).backups)
    }
    const remaining = fs.readdirSync(directory).filter((file) => file.startsWith(`${name}.bak.`) && file !== path.basename(manual) && fs.lstatSync(path.join(directory, file)).isFile())
    expect(remaining.sort()).toEqual(backups.slice(-5).map((file) => path.basename(file)).sort())
    expect(fs.readFileSync(backups.at(-1)!, 'utf8')).toContain('sk-sixth')
  })

  it('removes no backup when the save does not complete', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    const directory = path.dirname(result.path)
    const seeded = Array.from({ length: 6 }, (_, index) => {
      const file = path.join(directory, `${path.basename(result.path)}.bak.00000000-0000-4000-8000-00000000000${index}`)
      fs.writeFileSync(file, `old ${index}`)
      fs.utimesSync(file, new Date(2026, 0, index + 1), new Date(2026, 0, index + 1))
      return file
    })
    // Two files change, and the second one cannot be put in place.
    write(f.configPath, { ...read(f.configPath), deploymentMode: '1p' })
    const rename = fs.renameSync.bind(fs)
    let writes = 0
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (++writes === 2) throw new Error('blocked')
      rename(source, target)
    })
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-new' })).rejects.toThrow('原配置已保留或恢复')
    for (const file of seeded) expect(fs.existsSync(file), file).toBe(true)
  })

  it('rolls back all committed files when a later rename fails, retaining backups', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(f.configPath, { ...read(f.configPath), deploymentMode: '1p' })
    const previous = snapshot(result.files)
    const rename = fs.renameSync.bind(fs)
    let writes = 0
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (++writes === 2) throw new Error('rename failure sk-do-not-echo')
      rename(source, target)
    })
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-new' })).rejects.toThrow('原配置已保留或恢复')
    expectSnapshot(previous)
    expect(fs.readdirSync(path.dirname(result.path)).some((file) => file.includes('.bak.'))).toBe(true)
    expect(fs.readdirSync(path.dirname(result.path)).some((file) => file.endsWith('.tmp'))).toBe(false)
  })

  it('rolls back newly created profiles and settings if metadata cannot be committed', async () => {
    const f = fixture()
    const rename = fs.renameSync.bind(fs)
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === f.metadataPath) throw new Error('blocked')
      rename(source, target)
    })
    await expect(f.service.saveGateway(input)).rejects.toThrow('原配置已保留或恢复')
    expect(fs.readdirSync(path.dirname(f.metadataPath))).toEqual([])
    expect(fs.existsSync(f.configPath)).toBe(false)
    expect(fs.existsSync(path.join(f.developerDirectory, 'developer_settings.json'))).toBe(false)
  })

  it('preserves concurrent replacements instead of overwriting them during rollback', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(f.configPath, { deploymentMode: '1p' })
    const rename = fs.renameSync.bind(fs)
    let writes = 0
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      rename(source, target)
      if (++writes === 1) write(result.path, { concurrent: 'replacement' })
    })
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-new' })).rejects.toThrow('未覆盖外部改动')
    expect(read(result.path)).toEqual({ concurrent: 'replacement' })
    expect(read(f.configPath)).toEqual({ deploymentMode: '1p' })
  })

  it('waits out a scanner briefly holding a file while saving', async () => {
    const f = fixture()
    const rename = fs.renameSync.bind(fs)
    let held = 2
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (held > 0 && path.resolve(String(target)) === path.resolve(f.configPath)) {
        held -= 1
        throw heldError('EPERM')
      }
      rename(source, target)
    })
    const result = await f.service.saveGateway(input)
    expect(held).toBe(0)
    expect(read(f.configPath)).toEqual({ deploymentMode: '3p' })
    expect(read(result.path)).toEqual(buildClaudeDesktopGatewayConfig(input))
    expectNoStagedFiles(f)
  })

  it('keeps the original wording and the previous files when a file stays held', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(f.configPath, { ...read(f.configPath), deploymentMode: '1p' })
    const previous = snapshot(result.files)
    const rename = fs.renameSync.bind(fs)
    let attempts = 0
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (path.resolve(String(target)) === path.resolve(f.configPath)) {
        attempts += 1
        throw heldError('EPERM')
      }
      rename(source, target)
    })
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-new' })).rejects.toThrow('原配置已保留或恢复')
    expect(attempts).toBe(5)
    expectSnapshot(previous)
    expectNoStagedFiles(f)
  })

  it('checks the files again before retrying a held save', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(f.configPath, { ...read(f.configPath), deploymentMode: '1p' })
    const gatewayBefore = fs.readFileSync(result.path, 'utf8')
    const rename = fs.renameSync.bind(fs)
    let held = false
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (!held && path.resolve(String(target)) === path.resolve(f.configPath)) {
        held = true
        // Claude Desktop saves its own change while the toolbox waits.
        write(f.configPath, { deploymentMode: '1p', concurrent: true })
        throw heldError('EPERM')
      }
      rename(source, target)
    })
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-new' })).rejects.toThrow('原配置已保留或恢复')
    expect(held).toBe(true)
    expect(read(f.configPath)).toEqual({ deploymentMode: '1p', concurrent: true })
    expect(fs.readFileSync(result.path, 'utf8')).toBe(gatewayBefore)
  })

  it('waits out a briefly held file while putting the previous files back', async () => {
    const f = fixture()
    const result = await f.service.saveGateway(input)
    write(f.configPath, { ...read(f.configPath), deploymentMode: '1p' })
    const previous = snapshot(result.files)
    const rename = fs.renameSync.bind(fs)
    let rollbackHeld = 1
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(source).includes('.xingmang-rollback-')) {
        if (rollbackHeld > 0) {
          rollbackHeld -= 1
          throw heldError('EBUSY')
        }
      } else if (path.resolve(String(target)) === path.resolve(f.configPath)) {
        throw new Error('rename failure sk-do-not-echo')
      }
      rename(source, target)
    })
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-new' })).rejects.toThrow('原配置已保留或恢复')
    expect(rollbackHeld).toBe(0)
    expectSnapshot(previous)
    expectNoStagedFiles(f)
  })

  it('cleans partially written staged files without changing any target', async () => {
    const f = fixture()
    const writeFile = fs.writeFileSync.bind(fs)
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      writeFile(file, data, options)
      throw new Error('disk failure sk-do-not-echo')
    })
    await expect(f.service.saveGateway(input)).rejects.toThrow('原配置已保留或恢复')
    expect(fs.readdirSync(path.dirname(f.metadataPath))).toEqual([])
  })

  it('refuses hard-linked settings files', async () => {
    const f = fixture()
    const target = path.join(f.directory, 'outside.json')
    write(target, { keep: true })
    fs.mkdirSync(f.profileDirectory, { recursive: true })
    fs.linkSync(target, f.configPath)
    await expect(f.service.saveGateway(input)).rejects.toThrow('单链接普通文件')
    expect(read(target)).toEqual({ keep: true })
  })

  it('rejects a junction before writing credentials', async () => {
    const f = fixture()
    const destination = path.join(f.directory, 'outside')
    fs.mkdirSync(destination)
    fs.mkdirSync(path.dirname(f.profileDirectory), { recursive: true })
    fs.symlinkSync(destination, f.profileDirectory, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(f.service.saveGateway(input)).rejects.toThrow('符号链接或目录联接')
    expect(fs.readdirSync(destination)).toEqual([])
  })

  it('rejects relative directories and deduplicates repeated developer profiles', async () => {
    const f = fixture()
    expect(() => createClaudeDesktopConfigService({ ...f.options, profileDirectory: 'relative' })).toThrow('绝对路径')
    const service = createClaudeDesktopConfigService({ ...f.options, developerDirectories: [f.profileDirectory, f.profileDirectory, f.developerDirectory] })
    const result = await service.saveGateway(input)
    expect(new Set(result.files).size).toBe(result.files.length)
  })
})

// 0.2.12 写型号清单的原样（#685 的 buildClaudeDesktopModelList，#746 删掉了）。修复只认它写得出来的清单。
function legacyWriterList(availableModels: readonly string[], selectedModel: string): string[] {
  const others = [...new Set(availableModels.map((model) => model.trim()))]
    .filter((model) => /^claude-/i.test(model) && model !== selectedModel)
    .sort((left, right) => left.localeCompare(right))
  return [selectedModel, ...others].slice(0, 20)
}

describe('legacyClaudeDesktopSelectedModel', () => {
  it('recognizes every list the 0.2.12 writer produced and returns the model the customer picked', () => {
    const available = ['gpt-6', 'claude-sonnet-5', ' claude-opus-5-5 ', 'claude-fable-5', 'claude-sonnet-5', 'gemini-3-pro', 'claude-haiku-4-5-20251001']
    expect(legacyClaudeDesktopSelectedModel(legacyWriterList(available, 'claude-sonnet-5'))).toBe('claude-sonnet-5')
    expect(legacyClaudeDesktopSelectedModel(legacyWriterList(available, 'gpt-6'))).toBe('gpt-6')
    const many = Array.from({ length: 30 }, (_, index) => `claude-model-${String(index).padStart(2, '0')}`)
    expect(legacyClaudeDesktopSelectedModel(legacyWriterList(many, 'claude-model-29'))).toBe('claude-model-29')
  })

  it('leaves alone anything the 0.2.12 writer could not have produced', () => {
    expect(legacyClaudeDesktopSelectedModel(['claude-sonnet-5'])).toBeNull()
    expect(legacyClaudeDesktopSelectedModel([])).toBeNull()
    expect(legacyClaudeDesktopSelectedModel('claude-sonnet-5')).toBeNull()
    // Reordered, foreign or object entries, padding, duplicates and an overlong list all mean someone else edited it.
    expect(legacyClaudeDesktopSelectedModel(['claude-sonnet-5', 'claude-opus-5-5', 'claude-fable-5'])).toBeNull()
    expect(legacyClaudeDesktopSelectedModel(['claude-sonnet-5', 'claude-fable-5', 'gpt-6'])).toBeNull()
    expect(legacyClaudeDesktopSelectedModel(['claude-sonnet-5', { name: 'claude-fable-5' }])).toBeNull()
    expect(legacyClaudeDesktopSelectedModel(['claude-sonnet-5', ' claude-fable-5'])).toBeNull()
    expect(legacyClaudeDesktopSelectedModel(['claude-sonnet-5', 'claude-fable-5', 'claude-fable-5'])).toBeNull()
    expect(legacyClaudeDesktopSelectedModel(['claude-sonnet-5', 'claude-sonnet-5'])).toBeNull()
    const many = Array.from({ length: 21 }, (_, index) => `claude-model-${String(index).padStart(2, '0')}`)
    expect(legacyClaudeDesktopSelectedModel(many)).toBeNull()
  })
})

describe('Claude Desktop legacy model list repair', () => {
  const relayBaseUrls = ['https://xm.solov.cc', 'https://api.solov.cc']
  const legacyModels = ['claude-sonnet-5', 'claude-fable-5', 'claude-opus-5-5']

  it('narrows the toolbox profile to the picked model exactly as a fresh save would and keeps everything else', async () => {
    const f = fixture()
    const saved = await saveLegacyList(f, legacyModels)
    write(saved.path, { ...read(saved.path), custom: { preserved: true } })
    const before = fs.readFileSync(saved.path, 'utf8')
    const others = snapshot([f.metadataPath, f.configPath, markerPath(f), path.join(f.profileDirectory, 'developer_settings.json')])
    const result = await f.service.repairLegacyModelList(relayBaseUrls)
    expect(result).toMatchObject({ status: 'repaired', model: 'claude-sonnet-5' })
    expect(read(saved.path)).toEqual({ ...buildClaudeDesktopGatewayConfig({ ...input, models: ['claude-sonnet-5'] }), custom: { preserved: true } })
    if (result.status !== 'repaired') throw new Error('expected a repair')
    expect(result.backups).toHaveLength(1)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(before)
    expectSnapshot(others)
    expect(JSON.stringify(result)).not.toContain(input.apiKey)
    expect(await f.service.inspectConnection(input.baseUrl)).toMatchObject({ configured: true, model: 'claude-sonnet-5' })
    // Already single: a second pass reads but never writes again.
    const repaired = fs.readFileSync(saved.path, 'utf8')
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unchanged' })
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(repaired)
  })

  it('never touches a profile the toolbox did not save, even with the same list', async () => {
    const f = fixture()
    const manualPath = path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`)
    write(f.metadataPath, { appliedId: otherId, entries: [{ id: otherId, name: 'Manual' }] })
    write(manualPath, { ...buildClaudeDesktopGatewayConfig(input), inferenceModels: legacyModels })
    const previous = snapshot([f.metadataPath, manualPath])
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unowned' })
    expectSnapshot(previous)
  })

  it('leaves the multi-model list a current save writes alone', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: legacyModels })
    const previous = snapshot([saved.path])
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unrecognized', reason: 'model-list' })
    expectSnapshot(previous)
  })

  it('leaves single, missing or empty model lists as they are', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    let previous = snapshot([saved.path])
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unchanged' })
    expectSnapshot(previous)
    const { inferenceModels: _models, ...withoutModels } = read(saved.path)
    write(saved.path, withoutModels)
    previous = snapshot([saved.path])
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unchanged' })
    expectSnapshot(previous)
    fs.rmSync(saved.path)
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unchanged' })
    expect(fs.existsSync(saved.path)).toBe(false)
  })

  it('does not guess when the customer edited the list, pointed it elsewhere or broke the file', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: legacyModels })
    write(saved.path, { ...read(saved.path), inferenceModels: ['claude-sonnet-5', 'claude-opus-5-5', 'claude-fable-5'] })
    let previous = snapshot([saved.path])
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unrecognized', reason: 'model-list' })
    expectSnapshot(previous)

    write(saved.path, { ...read(saved.path), inferenceModels: legacyModels, inferenceGatewayBaseUrl: 'https://gateway.example' })
    previous = snapshot([saved.path])
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unrecognized', reason: 'gateway' })
    expectSnapshot(previous)

    fs.writeFileSync(saved.path, '{"inferenceModels": [', 'utf8')
    previous = snapshot([saved.path])
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toEqual({ status: 'unrecognized', reason: 'unreadable' })
    expectSnapshot(previous)
  })

  it('accepts the relay address with a trailing slash like the connection check does', async () => {
    const f = fixture()
    const saved = await saveLegacyList(f, legacyModels, { baseUrl: 'https://api.solov.cc/' })
    expect(await f.service.repairLegacyModelList(relayBaseUrls)).toMatchObject({ status: 'repaired', model: 'claude-sonnet-5' })
    expect(read(saved.path).inferenceModels).toEqual(['claude-sonnet-5'])
  })
})

describe('Claude Desktop connection route follow (batch 43 A)', () => {
  const from = 'https://xm.solov.cc'
  const to = 'https://xm-direct.solov.cc'
  const belongs = (key: string) => key === input.apiKey

  it('changes only the gateway address of the toolbox profile and keeps the models and authentication the customer set', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    // 客户在 Claude Desktop 里加了型号、留着 x-api-key，还有自己的设置。
    write(saved.path, { ...read(saved.path), inferenceModels: ['claude-opus-5', { name: 'claude-sonnet-5', displayName: 'Sonnet' }], custom: { preserved: true } })
    const before = fs.readFileSync(saved.path, 'utf8')
    const others = snapshot([f.metadataPath, f.configPath, markerPath(f), path.join(f.profileDirectory, 'developer_settings.json'), path.join(f.developerDirectory, 'developer_settings.json')])
    expect(await f.service.inspectOwnedRoute()).toEqual({ baseUrl: from, apiKey: input.apiKey, model: 'claude-opus-5' })

    const result = await f.service.followRoute(from, to, input.apiKey)
    expect(result.path).toBe(saved.path)
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(before.replace(`"${from}"`, `"${to}"`))
    expect(result.backups).toHaveLength(1)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(before)
    expectSnapshot(others)
    expect(JSON.stringify(result)).not.toContain(input.apiKey)
    expect(await f.service.inspectConnection(to, belongs)).toMatchObject({ configured: true, configurationReady: true, model: 'claude-opus-5' })
  })

  it('keeps the layout Claude Desktop wrote the profile in and a profile that lets Claude Desktop discover models', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    // Claude Desktop 自己重写过这份：四个空格缩进、CRLF、没有末尾换行、型号清单删了（自动获取）。
    const { inferenceModels: _models, ...gateway } = read(saved.path)
    const before = JSON.stringify(gateway, null, 4).replaceAll('\n', '\r\n')
    fs.writeFileSync(saved.path, before, 'utf8')
    expect(await f.service.inspectOwnedRoute()).toEqual({ baseUrl: from, apiKey: input.apiKey, model: null })

    await f.service.followRoute(from, to, input.apiKey)
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(before.replace(`"${from}"`, `"${to}"`))
  })

  it('checks the policy before the caller looks at the client a last time, and writes nothing when that look says no', async () => {
    const order: string[] = []
    const assertUnmanaged = vi.fn(async () => { order.push('policy') })
    const f = fixture({ assertUnmanaged })
    const saved = await f.service.saveGateway(input)
    const previous = snapshot([saved.path])
    order.length = 0
    await expect(f.service.followRoute(from, to, input.apiKey, async () => {
      order.push('recheck')
      throw new Error('Claude Desktop 还开着，已保留原配置')
    })).rejects.toThrow('还开着')
    expect(order).toEqual(['policy', 'recheck'])
    expectSnapshot(previous)

    await f.service.followRoute(from, to, input.apiKey, async () => { order.push('recheck') })
    expect(read(saved.path).inferenceGatewayBaseUrl).toBe(to)
  })

  it('does not take over a copy the customer applied in Claude Desktop, even with the same address and key', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const copyPath = path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`)
    write(copyPath, read(saved.path))
    const metadata = read(f.metadataPath) as { entries: unknown[] }
    write(f.metadataPath, { ...metadata, appliedId: otherId, entries: [...metadata.entries, { id: otherId, name: '星芒 AI 副本' }] })
    const previous = snapshot([saved.path, copyPath, f.metadataPath, f.configPath])
    // 连接自检照旧认它（地址、Key 都对得上），换线路不认：那份不是星芒的。
    expect(await f.service.inspectGatewayCredential(from, belongs)).not.toBeNull()
    expect(await f.service.inspectOwnedRoute()).toBeNull()
    await expect(f.service.followRoute(from, to, input.apiKey)).rejects.toThrow('在换线路前已变化')
    expectSnapshot(previous)
  })

  it.each([
    ['points elsewhere', { inferenceGatewayBaseUrl: 'https://gateway.example' }],
    ['uses another key', { inferenceGatewayApiKey: 'sk-hand-edited' }],
    ['switched to a dynamic credential', { inferenceCredentialKind: 'oidc' }],
  ])('writes nothing when the toolbox profile now %s', async (_case, edit) => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    write(saved.path, { ...read(saved.path), ...edit })
    const previous = snapshot([saved.path, f.metadataPath, f.configPath, markerPath(f)])
    await expect(f.service.followRoute(from, to, input.apiKey)).rejects.toThrow('在换线路前已变化')
    expectSnapshot(previous)
    expect(fs.readdirSync(path.dirname(saved.path)).filter((file) => file.includes('.bak.'))).toEqual([])
  })

  it('stops before writing when the account changes', async () => {
    let switched = false
    const f = fixture({ assertBeforeWrite: () => { if (switched) throw new Error('account switched') } })
    const saved = await f.service.saveGateway(input)
    const previous = snapshot([saved.path])
    switched = true
    await expect(f.service.followRoute(from, to, input.apiKey)).rejects.toThrow('账号已切换')
    expectSnapshot(previous)
  })
})

describe('Claude Desktop account switch with an existing replacement', () => {
  const model = 'claude-opus-5'
  const replacement = 'claude-sonnet-5'
  const change = { baseUrl: input.baseUrl, nextBaseUrl: input.baseUrl, from: input.apiKey, to: 'next-fixture', model }

  async function prepare(first: object, second: string | object) {
    const f = fixture()
    const { path: file } = await f.service.saveGateway(input)
    const other = { name: 'claude-haiku-5', displayName: '轻量' }
    write(file, { ...read(file), inferenceModels: [{ name: model, ...first }, other, second] })
    const before = fs.readFileSync(file, 'utf8')
    const confirm = () => f.service.switchAccount(change, async () => ({ replacement, offered: [replacement, other.name] }))
    return { file, other, before, confirm }
  }

  it('carries the default display name and options to a listed string without duplicating it', async () => {
    const custom = { displayName: '常用', options: { thinking: false } }
    const { file, other, before, confirm } = await prepare(custom, replacement)
    const result = await confirm()
    expect(read(file).inferenceModels).toEqual([{ name: replacement, ...custom }, other])
    expect(result.backups.map(backup => fs.readFileSync(backup, 'utf8'))).toEqual([before])
  })

  it('keeps the listed string as written when the original default has no options', async () => {
    const { file, other, confirm } = await prepare({}, replacement)
    await confirm()
    expect(read(file).inferenceModels).toEqual([replacement, other])
  })

  it('keeps both sets of compatible fields with random display names and options', async () => {
    await fc.assert(fc.asyncProperty(fc.string(), fc.boolean(), async (displayName, enabled) => {
      const listed = { name: replacement, options: { enabled }, label: '备选' }
      const { file, other, confirm } = await prepare({ displayName, options: { enabled } }, listed)
      await confirm()
      expect(read(file).inferenceModels).toEqual([{ ...listed, displayName }, other])
    }), { numRuns: 8 })
  })

  it.each(['displayName', 'options'])('leaves the entire profile alone when %s would be overwritten', async key => {
    const { file, before, confirm } = await prepare({ [key]: '原默认' }, { name: replacement, [key]: '已在菜单里' })
    await expect(confirm()).rejects.toThrow(/显示名或选项.*已保留原配置/)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.includes('.bak.'))).toEqual([])
  })
})

describe('Claude Desktop key follow (#1113)', () => {
  const baseUrl = 'https://xm.solov.cc'
  const nextKey = 'sk-claude-code-replacement'
  // 新 Key 能用的型号：默认用例里菜单上的都在。
  const offered = ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5']
  const change = (overrides: Partial<{ baseUrl: string; from: string; to: string; offered: readonly string[] }> = {}) => (
    { baseUrl, from: input.apiKey, to: nextKey, offered, ...overrides })

  it('changes only the gateway key of the toolbox profile and keeps everything the customer set', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    write(saved.path, { ...read(saved.path), inferenceModels: ['claude-opus-5', { name: 'claude-sonnet-5', displayName: 'Sonnet' }], custom: { preserved: true } })
    const before = fs.readFileSync(saved.path, 'utf8')
    const others = snapshot([f.metadataPath, f.configPath, markerPath(f), path.join(f.profileDirectory, 'developer_settings.json'), path.join(f.developerDirectory, 'developer_settings.json')])

    const result = await f.service.followKey(change({ baseUrl: `${baseUrl}/` }))
    expect(result.path).toBe(saved.path)
    expect(result.removedModels).toEqual([])
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(before.replace(`"${input.apiKey}"`, `"${nextKey}"`))
    expect(result.backups).toHaveLength(1)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(before)
    expectSnapshot(others)
    expect(JSON.stringify(result)).not.toContain(nextKey)
    expect(await f.service.inspectOwnedRoute()).toEqual({ baseUrl, apiKey: nextKey, model: 'claude-opus-5' })
  })

  it('takes the menu models the new key does not offer out in the same write, so the startup check cannot pick one', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5'] })
    write(saved.path, { ...read(saved.path), custom: { preserved: true } })
    const original = read(saved.path) as Record<string, unknown>
    const before = snapshot([saved.path, markerPath(f)])
    // 原来那把能用 Haiku，Claude Desktop 开机检查挑的就是它；新那把没有 Haiku。
    expect(claudeDesktopStartupCheckModel(['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5'])).toBe('claude-haiku-5')

    const result = await f.service.followKey(change({ offered: ['claude-opus-5', 'claude-sonnet-5'] }))
    expect(result.removedModels).toEqual(['claude-haiku-5'])
    expect(result.backups.map(file => fs.readFileSync(file, 'utf8'))).toEqual([...before.values()])
    expect(read(markerPath(f)).savedAlternatives).toEqual(['claude-sonnet-5'])
    expect(read(saved.path)).toEqual({ ...original, inferenceGatewayApiKey: nextKey, inferenceModels: [{ name: 'claude-opus-5' }, { name: 'claude-sonnet-5' }] })
    expect(await f.service.inspectGatewayCredential(baseUrl)).toEqual({ apiKey: nextKey, model: 'claude-opus-5', startupCheckModel: 'claude-sonnet-5' })
  })

  it('keeps the entries it leaves in the menu exactly as the customer wrote them', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    write(saved.path, { ...read(saved.path), inferenceModels: ['claude-opus-5', { name: 'claude-haiku-5', displayName: 'Haiku' }, { name: 'claude-sonnet-5', displayName: 'Sonnet' }] })
    const result = await f.service.followKey(change({ offered: ['claude-opus-5', 'claude-sonnet-5'] }))
    expect(result.removedModels).toEqual(['claude-haiku-5'])
    expect((read(saved.path) as { inferenceModels: unknown }).inferenceModels).toEqual(['claude-opus-5', { name: 'claude-sonnet-5', displayName: 'Sonnet' }])
  })

  it('writes nothing when the new key does not offer the default model in the profile it reads again before writing', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5', 'claude-sonnet-5'] })
    const previous = snapshot([saved.path, f.metadataPath, f.configPath, markerPath(f)])
    await expect(f.service.followKey(change({ offered: ['claude-sonnet-5'] }))).rejects.toThrow('新密钥不支持Claude Desktop 第三方推理配置里的默认型号')
    expectSnapshot(previous)
  })

  it('changes only the key when the profile leaves the model list to Claude Desktop', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: undefined })
    const before = fs.readFileSync(saved.path, 'utf8')
    expect(before).not.toContain('inferenceModels')
    const result = await f.service.followKey(change({ offered: [] }))
    expect(result.removedModels).toEqual([])
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(before.replace(`"${input.apiKey}"`, `"${nextKey}"`))
  })

  it('keeps the layout Claude Desktop wrote the profile in', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const before = JSON.stringify(read(saved.path), null, 4).replaceAll('\n', '\r\n')
    fs.writeFileSync(saved.path, before, 'utf8')
    await f.service.followKey(change())
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(before.replace(`"${input.apiKey}"`, `"${nextKey}"`))
  })

  it('writes nothing when the client is still open at the last look', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const previous = snapshot([saved.path])
    await expect(f.service.followKey(change(), async () => {
      throw new Error('Claude Desktop 还开着，已保留原配置')
    })).rejects.toThrow('还开着')
    expectSnapshot(previous)
  })

  it.each([
    ['points elsewhere', { inferenceGatewayBaseUrl: 'https://gateway.example' }],
    ['uses another key', { inferenceGatewayApiKey: 'sk-hand-edited' }],
  ])('writes nothing when the toolbox profile now %s', async (_case, edit) => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    write(saved.path, { ...read(saved.path), ...edit })
    const previous = snapshot([saved.path, f.metadataPath, f.configPath, markerPath(f)])
    await expect(f.service.followKey(change())).rejects.toThrow('在换密钥前已变化')
    expectSnapshot(previous)
  })

  it('does not take over a copy the customer applied in Claude Desktop', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const copyPath = path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`)
    write(copyPath, read(saved.path))
    const metadata = read(f.metadataPath) as { entries: unknown[] }
    write(f.metadataPath, { ...metadata, appliedId: otherId, entries: [...metadata.entries, { id: otherId, name: '星芒 AI 副本' }] })
    const previous = snapshot([saved.path, copyPath, f.metadataPath])
    await expect(f.service.followKey(change())).rejects.toThrow('在换密钥前已变化')
    expectSnapshot(previous)
  })

  it('refuses an unusable replacement key without touching the profile', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const previous = snapshot([saved.path])
    await expect(f.service.followKey(change({ to: 'sk-bad\nkey' }))).rejects.toThrow('API Key无效')
    expectSnapshot(previous)
  })
})

// 0.2.27 复查 L1：开机只读型号列表，服务端停用的从菜单里拿掉（不发消息）；新上的等客户保存一次。
describe('Claude Desktop model menu check', () => {
  const baseUrl = 'https://xm.solov.cc'
  const expected = { baseUrl, apiKey: input.apiKey }

  it.each([
    { removed: ['claude-haiku-5'], remaining: ['claude-sonnet-5'] },
    { removed: ['claude-opus-5'], remaining: ['claude-haiku-5'] },
    { removed: ['claude-sonnet-5', 'claude-haiku-5'], remaining: [] },
    { removed: ['claude-opus-5', 'claude-sonnet-5'], remaining: [] },
  ])('backs up the profile and retires ownership with $removed during startup', async ({ removed, remaining }) => {
    const f = fixture()
    const models = ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5']
    const saved = await f.service.saveGateway({ ...input, models })
    const marker = markerPath(f)
    const before = snapshot([saved.path, marker])
    const result = await f.service.removeModels(expected, removed)
    expect(result.removed).toEqual(removed)
    expect(result.backups.map(file => fs.readFileSync(file, 'utf8'))).toEqual([...before.values()])
    expect(read(saved.path).inferenceModels).toEqual(models.filter(name => !removed.includes(name)).map(name => ({ name })))
    expect(read(marker).savedAlternatives).toEqual(remaining)
  })

  it('rolls back startup pruning if the matching ownership update fails', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5', 'claude-sonnet-5'] })
    const marker = markerPath(f)
    const before = snapshot([saved.path, marker])
    const rename = fs.renameSync.bind(fs)
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === marker) throw new Error('模拟归属记录写入失败')
      rename(from, to)
    })
    await expect(f.service.removeModels(expected, ['claude-sonnet-5'])).rejects.toThrow('原配置已保留或恢复')
    expectSnapshot(before)
    expectNoStagedFiles(f)
  })

  it('clears stale ownership when only the default is left before a switch', async () => {
    const f = fixture()
    const model = 'claude-opus-5'
    const saved = await f.service.saveGateway({ ...input, models: [model, 'claude-sonnet-5'] })
    write(saved.path, { ...read(saved.path), inferenceModels: [{ name: model }] })
    await f.service.switchAccount({ baseUrl, nextBaseUrl: baseUrl, from: input.apiKey, to: 'next-fixture', model },
      async () => ({ replacement: null, offered: [model] }))
    expect(read(markerPath(f)).savedAlternatives).toEqual([])
  })

  it('never adopts a personal entry while pruning another model', async () => {
    const f = fixture()
    const model = 'claude-opus-5'
    const personal = 'claude-haiku-5'
    const saved = await f.service.saveGateway({ ...input, models: [model, 'claude-sonnet-5'] })
    write(saved.path, { ...read(saved.path), inferenceModels: [model, 'claude-sonnet-5', personal].map(name => ({ name })) })
    await f.service.removeModels(expected, ['claude-sonnet-5'])
    const before = snapshot([saved.path, markerPath(f)])
    await expect(f.service.switchAccount({ baseUrl, nextBaseUrl: baseUrl, from: input.apiKey, to: 'next-fixture', model },
      async () => ({ replacement: null, offered: [model] }))).rejects.toThrow('已保留原配置')
    expectSnapshot(before)
    expect(read(markerPath(f)).savedAlternatives).toEqual([])
  })

  it('hands the toolbox profile id, key and menu over without checking the management policy', async () => {
    const assertUnmanaged = vi.fn(async () => undefined)
    const f = fixture({ assertUnmanaged })
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5', 'claude-sonnet-5'] })
    assertUnmanaged.mockClear()
    const id = path.basename(saved.path, '.json')
    expect(await f.service.inspectOwnedModelMenu()).toEqual({
      id, baseUrl, apiKey: input.apiKey, models: ['claude-opus-5', 'claude-sonnet-5'], legacy: false,
    })
    expect(assertUnmanaged).not.toHaveBeenCalled()
  })

  it('reports an empty menu when Claude Desktop discovers the models itself, and flags the 0.2.12 list', async () => {
    const f = fixture()
    await f.service.saveGateway({ ...input, models: undefined })
    expect(await f.service.inspectOwnedModelMenu()).toMatchObject({ models: [], legacy: false })
    await saveLegacyList(f, ['claude-opus-5', 'claude-haiku-5', 'claude-sonnet-5'])
    expect(await f.service.inspectOwnedModelMenu()).toMatchObject({ models: ['claude-opus-5', 'claude-haiku-5', 'claude-sonnet-5'], legacy: true })
  })

  it('does not hand over a copy the customer applied, the official login or a profile it did not save', async () => {
    const f = fixture()
    expect(await f.service.inspectOwnedModelMenu()).toBeNull()
    const saved = await f.service.saveGateway(input)
    write(f.configPath, { ...read(f.configPath), deploymentMode: '1p' })
    expect(await f.service.inspectOwnedModelMenu()).toBeNull()
    write(f.configPath, { ...read(f.configPath), deploymentMode: '3p' })
    const copyPath = path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`)
    write(copyPath, read(saved.path))
    const metadata = read(f.metadataPath) as { entries: unknown[] }
    write(f.metadataPath, { ...metadata, appliedId: otherId, entries: [...metadata.entries, { id: otherId, name: '星芒 AI 副本' }] })
    expect(await f.service.inspectOwnedModelMenu()).toBeNull()
  })

  it('takes the retired models out and keeps every other entry and field the customer had', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    write(saved.path, { ...read(saved.path), inferenceModels: ['claude-opus-5', { name: 'claude-sonnet-4', displayName: 'Old' }, { name: 'claude-sonnet-5', displayName: 'Sonnet' }, 'claude-haiku-5'], custom: { preserved: true } })
    const original = read(saved.path)
    const before = fs.readFileSync(saved.path, 'utf8')
    const others = snapshot([f.metadataPath, f.configPath, markerPath(f)])

    const result = await f.service.removeModels({ baseUrl: `${baseUrl}/`, apiKey: input.apiKey }, ['claude-sonnet-4', 'claude-opus-4'])
    expect(result.removed).toEqual(['claude-sonnet-4'])
    expect(read(saved.path)).toEqual({ ...original, inferenceModels: [
      { name: 'claude-opus-5' }, { name: 'claude-sonnet-5', displayName: 'Sonnet' }, { name: 'claude-haiku-5' },
    ] })
    expect(result.backups).toHaveLength(1)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(before)
    expectSnapshot(others)
    expect(JSON.stringify(result)).not.toContain(input.apiKey)
    // 默认还是原来那个；剩下几个时写成对象，开机修复不会把它当成 0.2.12 那串。
    expect(await f.service.inspectOwnedRoute()).toEqual({ baseUrl, apiKey: input.apiKey, model: 'claude-opus-5' })
    expect(legacyClaudeDesktopSelectedModel((read(saved.path) as { inferenceModels: unknown }).inferenceModels)).toBeNull()
    expect(await f.service.repairLegacyModelList([baseUrl])).toEqual({ status: 'unrecognized', reason: 'model-list' })
  })

  it('lets the next model in the menu become the default when the default is retired', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5', 'claude-sonnet-5'] })
    const result = await f.service.removeModels(expected, ['claude-opus-5'])
    expect(result.removed).toEqual(['claude-opus-5'])
    expect((read(saved.path) as { inferenceModels: unknown }).inferenceModels).toEqual([{ name: 'claude-sonnet-5' }])
    expect(await f.service.inspectOwnedRoute()).toEqual({ baseUrl, apiKey: input.apiKey, model: 'claude-sonnet-5' })
  })

  it('never empties the menu and leaves the file alone when nothing in it is retired', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5', 'claude-sonnet-5'] })
    const previous = snapshot([saved.path])
    commit.mockClear()
    expect(await f.service.removeModels(expected, ['claude-opus-5', 'claude-sonnet-5'])).toEqual({ path: saved.path, backups: [], removed: [] })
    expect(await f.service.removeModels(expected, ['claude-haiku-5'])).toEqual({ path: saved.path, backups: [], removed: [] })
    expect(commit).not.toHaveBeenCalled()
    expectSnapshot(previous)
  })

  it('checks the policy, then lets the caller look at the client a last time, and writes nothing when that look says no', async () => {
    const order: string[] = []
    const assertUnmanaged = vi.fn(async () => { order.push('policy') })
    const f = fixture({ assertUnmanaged })
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5', 'claude-sonnet-4'] })
    order.length = 0
    const previous = snapshot([saved.path])
    await expect(f.service.removeModels(expected, ['claude-sonnet-4'], async () => {
      order.push('recheck')
      throw new Error('Claude Desktop 已经打开了，这次不拿掉型号')
    })).rejects.toThrow('已经打开了')
    expect(order).toEqual(['policy', 'recheck'])
    expectSnapshot(previous)
  })

  it.each([
    ['points elsewhere', { inferenceGatewayBaseUrl: 'https://gateway.example' }],
    ['uses another key', { inferenceGatewayApiKey: 'sk-hand-edited' }],
  ])('writes nothing when the toolbox profile now %s', async (_case, edit) => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: ['claude-opus-5', 'claude-sonnet-4'] })
    write(saved.path, { ...read(saved.path), ...edit })
    const previous = snapshot([saved.path, f.metadataPath, f.configPath, markerPath(f)])
    await expect(f.service.removeModels(expected, ['claude-sonnet-4'])).rejects.toThrow('在拿掉停用的型号前已变化')
    expectSnapshot(previous)
  })

  it('leaves a profile without a model list and the 0.2.12 list to Claude Desktop and the startup repair', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway({ ...input, models: undefined })
    const discovered = snapshot([saved.path])
    expect((await f.service.removeModels(expected, ['claude-opus-5'])).removed).toEqual([])
    expectSnapshot(discovered)
    await saveLegacyList(f, ['claude-opus-5', 'claude-haiku-5'])
    const legacy = snapshot([saved.path])
    expect((await f.service.removeModels(expected, ['claude-haiku-5'])).removed).toEqual([])
    expectSnapshot(legacy)
  })
})

describe('Claude Desktop official login switch', () => {
  const belongs = (key: string) => key === input.apiKey

  it('switches to the official login by changing only the deployment mode and keeps the toolbox profile', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    // Claude Desktop 自己重写过这份：四个空格缩进、CRLF，还有客户自己的 MCP 和偏好。
    const before = JSON.stringify({ deploymentMode: '3p', mcpServers: { example: { command: 'example' } }, preferences: { theme: 'dark' } }, null, 4).replaceAll('\n', '\r\n')
    fs.writeFileSync(f.configPath, before, 'utf8')
    const others = snapshot([saved.path, f.metadataPath, markerPath(f), path.join(f.profileDirectory, 'developer_settings.json'), path.join(f.developerDirectory, 'developer_settings.json')])

    const result = await f.service.useOfficialLogin()
    expect(result.path).toBe(f.configPath)
    expect(fs.readFileSync(f.configPath, 'utf8')).toBe(before.replace('"3p"', '"1p"'))
    expect(result.backups).toHaveLength(1)
    expect(fs.readFileSync(result.backups[0], 'utf8')).toBe(before)
    expectSnapshot(others)
    expect(JSON.stringify(result)).not.toContain(input.apiKey)
    expect(await f.service.inspectConnection(input.baseUrl, belongs)).toEqual({ configured: false, configurationReady: false, model: 'claude-opus-5',
      configurationSource: 'other', configurationError: null, officialAccount: true })
  })

  it('switches back to the toolbox profile without saving it again when it still belongs to the current account', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    await f.service.useOfficialLogin()
    const others = snapshot([saved.path, f.metadataPath, markerPath(f)])

    const result = await f.service.useGatewayLogin(`${input.baseUrl}/`, belongs)
    expect(result).toMatchObject({ outcome: 'switched', path: f.configPath })
    expect(read(f.configPath)).toEqual({ deploymentMode: '3p' })
    expectSnapshot(others)
    expect(JSON.stringify(result)).not.toContain(input.apiKey)
    expect(await f.service.inspectConnection(input.baseUrl, belongs)).toEqual({ configured: true, configurationReady: true, model: 'claude-opus-5',
      configurationSource: 'xingmang', configurationError: null })
  })

  it('switches back onto the current route when the route changed during the official login (#1112)', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    await f.service.useOfficialLogin()
    // Claude Desktop 自己重写过这份：四个空格缩进、CRLF，地址末尾带一个斜杠。
    const profile = JSON.stringify({ ...read(saved.path), inferenceGatewayBaseUrl: `${input.baseUrl}/` }, null, 4).replaceAll('\n', '\r\n')
    fs.writeFileSync(saved.path, profile, 'utf8')
    const others = snapshot([f.metadataPath, markerPath(f)])
    const direct = 'https://xm-direct.solov.cc'
    // 归属按这份现在所在的那条线路认。
    const owned = vi.fn((key: string, baseUrl: string) => key === input.apiKey && baseUrl === input.baseUrl)

    const result = await f.service.useGatewayLogin(direct, owned, [input.baseUrl, direct])
    expect(result).toEqual({ outcome: 'switched', path: f.configPath, backups: [expect.any(String), expect.any(String)],
      moved: { from: input.baseUrl, apiKey: input.apiKey } })
    expect(owned).toHaveBeenCalledWith(input.apiKey, input.baseUrl)
    expect(read(f.configPath)).toEqual({ deploymentMode: '3p' })
    // 只换了地址，别的字和排版照原样；改前那份留了备份。
    expect(fs.readFileSync(saved.path, 'utf8')).toBe(profile.replace(`"${input.baseUrl}/"`, `"${direct}"`))
    expect(result.outcome === 'switched' && result.backups.map((backup) => fs.readFileSync(backup, 'utf8'))).toContain(profile)
    expectSnapshot(others)
    expect(await f.service.inspectConnection(direct, belongs)).toEqual({ configured: true, configurationReady: true, model: 'claude-opus-5',
      configurationSource: 'xingmang', configurationError: null })
  })

  it.each([
    // 换线路那边换过、客户端退出时又把旧的那份写了回来：归属已经记在当前线路上，不替它认回去。
    ['its key is recorded on the current route only', (key: string, baseUrl: string) => key === input.apiKey && baseUrl === 'https://xm-direct.solov.cc'],
    ['its key belongs to another account', () => false],
  ])('asks to connect again without writing when the toolbox profile left on the old route %s', async (_case, owned) => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    await f.service.useOfficialLogin()
    const previous = snapshot([f.configPath, f.metadataPath, markerPath(f), saved.path])
    await expect(f.service.useGatewayLogin('https://xm-direct.solov.cc', owned, [input.baseUrl, 'https://xm-direct.solov.cc'])).resolves.toEqual({ outcome: 'reconnect' })
    expectSnapshot(previous)
  })

  it('reports the official login even when the toolbox never saved a profile', async () => {
    const f = fixture()
    write(f.configPath, { deploymentMode: '1p' })
    expect(await f.service.inspectConnection(input.baseUrl)).toEqual({ configured: false, configurationReady: false, model: null,
      configurationSource: 'missing', configurationError: null, officialAccount: true })
    await expect(f.service.useGatewayLogin(input.baseUrl, belongs)).resolves.toEqual({ outcome: 'reconnect' })
    expect(read(f.configPath)).toEqual({ deploymentMode: '1p' })
  })

  it('still reports the official login when the dormant third-party files cannot be read, but not under a policy', async () => {
    const assertUnmanaged = vi.fn(async () => undefined)
    const f = fixture({ assertUnmanaged })
    await f.service.saveGateway(input)
    await f.service.useOfficialLogin()
    fs.writeFileSync(f.metadataPath, '{"entries": [', 'utf8')
    expect(await f.service.inspectConnection(input.baseUrl, belongs)).toEqual({ configured: false, configurationReady: false, model: null,
      configurationSource: 'other', configurationError: null, officialAccount: true })
    assertUnmanaged.mockRejectedValueOnce(new Error('检测到管理策略'))
    expect(await f.service.inspectConnection(input.baseUrl, belongs)).toMatchObject({ configurationSource: 'unknown', configurationError: expect.any(String) })
    expect(await f.service.inspectConnection(input.baseUrl, belongs)).toMatchObject({ officialAccount: true, configurationError: null })
  })

  it.each([
    ['belongs to another account', (_f: ReturnType<typeof fixture>, _saved: string) => undefined, () => false, input.baseUrl],
    ['points at another route', (_f: ReturnType<typeof fixture>, _saved: string) => undefined, belongs, 'https://xm-direct.solov.cc'],
    ['was removed', (_f: ReturnType<typeof fixture>, saved: string) => fs.rmSync(saved), belongs, input.baseUrl],
    ['was switched to a dynamic credential', (_f: ReturnType<typeof fixture>, saved: string) => write(saved, { ...read(saved), inferenceCredentialKind: 'oidc' }), belongs, input.baseUrl],
    ['is no longer the applied profile', (f: ReturnType<typeof fixture>) => {
      const metadata = read(f.metadataPath) as { entries: unknown[] }
      write(path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`), {})
      write(f.metadataPath, { ...metadata, appliedId: otherId, entries: [...metadata.entries, { id: otherId, name: 'Default' }] })
    }, belongs, input.baseUrl],
  ])('asks to connect again without writing when the toolbox profile %s', async (_case, edit, owner, baseUrl) => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    await f.service.useOfficialLogin()
    edit(f, saved.path)
    const previous = snapshot([f.configPath, f.metadataPath, markerPath(f)])
    await expect(f.service.useGatewayLogin(baseUrl, owner)).resolves.toEqual({ outcome: 'reconnect' })
    expectSnapshot(previous)
  })

  // yoyo 2026-12-13「桌面端接管」：CC Switch 4.0.54 在配置库里加一份固定编号的「CC Switch」并把 appliedId 指过去，
  // 星芒那份原样留着（src-tauri/src/claude_desktop_config.rs 的 MetaPatch）。
  describe('after CC Switch switched it to its own profile', () => {
    const ccSwitchId = '00000000-0000-4000-8000-000000157210'
    async function takenOver() {
      const f = fixture()
      const saved = await f.service.saveGateway(input)
      const metadata = read(f.metadataPath) as { entries: unknown[] }
      const ccSwitchPath = path.join(f.profileDirectory, 'configLibrary', `${ccSwitchId}.json`)
      write(ccSwitchPath, { ...read(saved.path), inferenceGatewayBaseUrl: 'https://api.other-relay.example', inferenceGatewayApiKey: 'sk-cc-switch-provider', inferenceModels: ['claude-sonnet-other'] })
      write(f.metadataPath, { ...metadata, appliedId: ccSwitchId, entries: [...metadata.entries, { id: ccSwitchId, name: 'CC Switch' }] })
      write(f.configPath, { deploymentMode: '3p' })
      return { f, saved, ccSwitchPath }
    }

    it('flags the CC Switch profile only while it is in use and not the current account\'s', async () => {
      const { f, saved } = await takenOver()
      expect(await f.service.inspectConnection(input.baseUrl, belongs)).toEqual({ configured: false, configurationReady: true, model: 'claude-sonnet-other',
        configurationSource: 'other', configurationError: null, ccSwitchProfile: true })
      // 官方登录时 Claude Desktop 不读第三方那几份，不算被接管。
      write(f.configPath, { deploymentMode: '1p' })
      expect(await f.service.inspectConnection(input.baseUrl, belongs)).not.toHaveProperty('ccSwitchProfile')
      // 客户自己在 Claude Desktop 里配的别家（别的编号）照旧不提示。
      write(f.configPath, { deploymentMode: '3p' })
      const metadata = read(f.metadataPath) as { entries: Array<{ id: string }> }
      write(path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`), { ...read(saved.path), inferenceGatewayApiKey: 'sk-someone-else' })
      write(f.metadataPath, { ...metadata, appliedId: otherId, entries: [...metadata.entries, { id: otherId, name: '别人的' }] })
      expect(await f.service.inspectConnection(input.baseUrl, belongs)).not.toHaveProperty('ccSwitchProfile')
    })

    it('points Claude Desktop back at the toolbox profile without refilling it and leaves CC Switch\'s profile alone', async () => {
      const { f, saved, ccSwitchPath } = await takenOver()
      const others = snapshot([saved.path, ccSwitchPath, f.configPath, markerPath(f)])
      const metadataBefore = fs.readFileSync(f.metadataPath, 'utf8')

      const result = await f.service.useGatewayLogin(input.baseUrl, belongs)
      expect(result).toMatchObject({ outcome: 'switched', path: f.metadataPath, fromCcSwitch: true })
      const metadata = read(f.metadataPath) as { appliedId: string; entries: Array<{ id: string; name: string }> }
      expect(metadata.appliedId).toBe(read(markerPath(f)).id)
      expect(metadata.entries.map((entry) => entry.name)).toEqual(['星芒 AI', 'CC Switch'])
      expect(result.outcome === 'switched' ? result.backups.map((file) => fs.readFileSync(file, 'utf8')) : []).toEqual([metadataBefore])
      expectSnapshot(others)
      expect(JSON.stringify(result)).not.toContain(input.apiKey)
      expect(await f.service.inspectConnection(input.baseUrl, belongs)).toEqual({ configured: true, configurationReady: true, model: 'claude-opus-5',
        configurationSource: 'xingmang', configurationError: null })
    })

    it('asks to connect again without writing when the toolbox profile cannot be pointed back at', async () => {
      const { f } = await takenOver()
      const files = [f.configPath, f.metadataPath]
      // 星芒那份的密钥不是当前账号的。
      const previous = snapshot(files)
      expect(await f.service.useGatewayLogin(input.baseUrl, () => false)).toEqual({ outcome: 'reconnect' })
      expectSnapshot(previous)
      // 星芒那份不在配置库的登记里了：指回去 Claude Desktop 就读不到。
      const metadata = read(f.metadataPath) as { entries: Array<{ id: string }> }
      write(f.metadataPath, { ...metadata, entries: metadata.entries.filter((entry) => entry.id === ccSwitchId) })
      const unlisted = snapshot(files)
      expect(await f.service.useGatewayLogin(input.baseUrl, belongs)).toEqual({ outcome: 'reconnect' })
      expectSnapshot(unlisted)
      // 星芒从没替这台电脑写过。
      const fresh = fixture()
      write(fresh.metadataPath, { entries: [{ id: ccSwitchId, name: 'CC Switch' }], appliedId: ccSwitchId })
      write(path.join(fresh.profileDirectory, 'configLibrary', `${ccSwitchId}.json`), { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'https://api.other-relay.example', inferenceGatewayApiKey: 'sk-cc-switch-provider' })
      write(fresh.configPath, { deploymentMode: '3p' })
      expect(await fresh.service.useGatewayLogin(input.baseUrl, belongs)).toEqual({ outcome: 'reconnect' })
    })
  })

  it('leaves the choice alone when the client is on another gateway or already on the requested login', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const metadata = read(f.metadataPath) as { entries: unknown[] }
    write(path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`), { ...read(saved.path), inferenceGatewayApiKey: 'sk-someone-else' })
    write(f.metadataPath, { ...metadata, appliedId: otherId, entries: [...metadata.entries, { id: otherId, name: '别人的' }] })
    const previous = snapshot([f.configPath, f.metadataPath])
    await expect(f.service.useOfficialLogin(belongs)).rejects.toThrow('Claude Desktop 的设置刚被修改，本次未切换，原设置保持不变。请再次点击。')
    await expect(f.service.useGatewayLogin(input.baseUrl, belongs)).rejects.toThrow('Claude Desktop 的设置刚被修改，本次未切换，原设置保持不变。请再次点击。')
    expectSnapshot(previous)

    write(f.metadataPath, metadata)
    await f.service.useOfficialLogin()
    const again = await f.service.useOfficialLogin(belongs).catch((error: unknown) => error)
    // 客户看到的只说再点一次；哪一条没对上挂在 cause 上进运行日志（#1111 第4条）。
    expect(again).toMatchObject({
      message: 'Claude Desktop 的设置刚被修改，本次未切换，原设置保持不变。请再次点击。',
      cause: { message: 'Claude Desktop 第三方推理配置：deploymentMode 已经是 1p' },
    })
    expect(read(f.configPath)).toEqual({ deploymentMode: '1p' })
  })

  it('switches a copy the customer made of the toolbox profile only while its key is the current account', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const metadata = read(f.metadataPath) as { entries: unknown[] }
    write(path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`), read(saved.path))
    write(f.metadataPath, { ...metadata, appliedId: otherId, entries: [...metadata.entries, { id: otherId, name: '自己的' }] })
    // 首页认它是「当前账号」，切官方也得认，不然点了只会报「已变化」。
    expect(await f.service.inspectConnection(input.baseUrl, belongs)).toMatchObject({ configured: true })
    const previous = snapshot([f.configPath, f.metadataPath])
    await expect(f.service.useOfficialLogin()).rejects.toThrow('Claude Desktop 的设置刚被修改，本次未切换，原设置保持不变。请再次点击。')
    await expect(f.service.useOfficialLogin(() => false)).rejects.toThrow('Claude Desktop 的设置刚被修改，本次未切换，原设置保持不变。请再次点击。')
    expectSnapshot(previous)

    await f.service.useOfficialLogin(belongs)
    expect(read(f.configPath)).toEqual({ deploymentMode: '1p' })
    expect(read(f.metadataPath)).toMatchObject({ appliedId: otherId })
    // 切回来只认星芒写的那份：复制的那份不替他改回去，交给「连接 Claude Desktop」重新保存。
    await expect(f.service.useGatewayLogin(input.baseUrl, belongs)).resolves.toEqual({ outcome: 'reconnect' })
    expect(read(f.configPath)).toEqual({ deploymentMode: '1p' })
  })

  it('stops before writing when the account changes or a policy appears', async () => {
    let switched = false
    const assertUnmanaged = vi.fn(async () => undefined)
    const f = fixture({ assertBeforeWrite: () => { if (switched) throw new Error('account switched') }, assertUnmanaged })
    await f.service.saveGateway(input)
    const previous = snapshot([f.configPath])
    switched = true
    await expect(f.service.useOfficialLogin()).rejects.toThrow('账号已切换')
    expectSnapshot(previous)
    switched = false
    assertUnmanaged.mockRejectedValueOnce(new Error('检测到管理策略'))
    await expect(f.service.useOfficialLogin()).rejects.toThrow('管理策略')
    expectSnapshot(previous)
  })
})

// #1073 评论第1条：五处写入各自抄了一份「读一遍、记下读到的」。这里钉住每一处交给提交的是哪几个文件、
// 什么顺序、读到的什么内容，以及写哪几个文件——提交时正是拿这份记录核对有没有别的程序改过、给哪几个
// 文件留 .bak、失败时还原成什么。
describe('Claude Desktop write snapshots', () => {
  const belongs = (key: string) => key === input.apiKey

  function onDisk(files: readonly string[]): [string, string | null][] {
    return files.map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null])
  }
  function committed(): { plans: string[]; snapshots: [string, string | null][] } {
    expect(commit).toHaveBeenCalledTimes(1)
    const [plans, snapshots] = commit.mock.calls[0]
    return { plans: plans.map((plan) => plan.path), snapshots: [...snapshots] }
  }
  function developerSettings(f: ReturnType<typeof fixture>): string[] {
    return [path.join(f.profileDirectory, 'developer_settings.json'), path.join(f.developerDirectory, 'developer_settings.json')]
  }
  function copyApplied(f: ReturnType<typeof fixture>, saved: string): string {
    const copyPath = path.join(f.profileDirectory, 'configLibrary', `${otherId}.json`)
    write(copyPath, read(saved))
    const metadata = read(f.metadataPath) as { entries: unknown[] }
    write(f.metadataPath, { ...metadata, appliedId: otherId, entries: [...metadata.entries, { id: otherId, name: '自己的' }] })
    return copyPath
  }

  it('records every file a first save reads, including the ones that do not exist yet', async () => {
    const f = fixture()
    const marker = path.join(f.dataDirectory, 'external-clients', 'claude-desktop',
      `${createHash('sha256').update(process.platform === 'win32' ? f.profileDirectory.toLowerCase() : f.profileDirectory).digest('hex')}.json`)
    commit.mockClear()
    const saved = await f.service.saveGateway(input)
    const order = [f.metadataPath, marker, saved.path, f.configPath, ...developerSettings(f)]
    expect(committed()).toEqual({
      plans: [saved.path, ...developerSettings(f), f.configPath, f.metadataPath, marker],
      snapshots: order.map((file) => [file, null]),
    })
  })

  it('records what a later save read from each file before replacing it', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    write(f.configPath, { deploymentMode: '1p', preferences: { theme: 'dark' } })
    const before = onDisk([f.metadataPath, markerPath(f), saved.path, f.configPath, ...developerSettings(f)])
    commit.mockClear()
    await f.service.saveGateway({ ...input, apiKey: 'sk-next' })
    expect(committed()).toEqual({
      plans: [saved.path, ...developerSettings(f), f.configPath, f.metadataPath, markerPath(f)],
      snapshots: before,
    })
  })

  it('records the owner marker and the toolbox profile for the legacy model repair', async () => {
    const f = fixture()
    const saved = await saveLegacyList(f, ['claude-sonnet-5', 'claude-fable-5', 'claude-opus-5-5'])
    const before = onDisk([markerPath(f), saved.path])
    commit.mockClear()
    expect(await f.service.repairLegacyModelList([input.baseUrl])).toMatchObject({ status: 'repaired' })
    expect(committed()).toEqual({ plans: [saved.path], snapshots: before })
  })

  it.each([
    ['route', (service: ReturnType<typeof fixture>['service']) => service.followRoute(input.baseUrl, 'https://xm-direct.solov.cc', input.apiKey)],
    ['key', (service: ReturnType<typeof fixture>['service']) => service.followKey({ baseUrl: input.baseUrl, from: input.apiKey, to: 'sk-next', offered: ['claude-opus-5'] })],
  ])('records the client settings, library, marker and toolbox profile when following the %s', async (_case, follow) => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const before = onDisk([f.configPath, f.metadataPath, markerPath(f), saved.path])
    commit.mockClear()
    await follow(f.service)
    expect(committed()).toEqual({ plans: [saved.path], snapshots: before })
  })

  it('records the client settings, library and marker when switching the toolbox profile to the official login', async () => {
    const f = fixture()
    await f.service.saveGateway(input)
    const before = onDisk([f.configPath, f.metadataPath, markerPath(f)])
    commit.mockClear()
    await f.service.useOfficialLogin(belongs)
    expect(committed()).toEqual({ plans: [f.configPath], snapshots: before })
  })

  it('also records the applied copy when switching a copy of the current account to the official login', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const copyPath = copyApplied(f, saved.path)
    const before = onDisk([f.configPath, f.metadataPath, markerPath(f), copyPath])
    commit.mockClear()
    await f.service.useOfficialLogin(belongs)
    expect(committed()).toEqual({ plans: [f.configPath], snapshots: before })
  })

  it('records the client settings, library, marker and toolbox profile when switching back from the official login', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    await f.service.useOfficialLogin()
    const before = onDisk([f.configPath, f.metadataPath, markerPath(f), saved.path])
    commit.mockClear()
    expect(await f.service.useGatewayLogin(input.baseUrl, belongs)).toMatchObject({ outcome: 'switched' })
    expect(committed()).toEqual({ plans: [f.configPath], snapshots: before })
  })

  it('also writes the toolbox profile when switching back from the official login onto another route', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    await f.service.useOfficialLogin()
    const before = onDisk([f.configPath, f.metadataPath, markerPath(f), saved.path])
    commit.mockClear()
    expect(await f.service.useGatewayLogin('https://xm-direct.solov.cc', belongs, [input.baseUrl])).toMatchObject({ outcome: 'switched' })
    expect(committed()).toEqual({ plans: [saved.path, f.configPath], snapshots: before })
  })
})

describe('Claude Desktop deployment mode edits', () => {
  const belongs = (key: string) => key === input.apiKey

  it('adds the official login to client settings that never chose one, in the layout Claude Desktop wrote', async () => {
    const f = fixture()
    await f.service.saveGateway(input)
    fs.writeFileSync(f.configPath, JSON.stringify({ preferences: { theme: 'dark' } }, null, 4).replaceAll('\n', '\r\n'), 'utf8')
    await f.service.useOfficialLogin()
    expect(fs.readFileSync(f.configPath, 'utf8'))
      .toBe('{\r\n    "preferences": {\r\n        "theme": "dark"\r\n    },\r\n    "deploymentMode": "1p"\r\n}')

    // A file with no line breaks at all comes back laid out with two spaces and LF.
    fs.writeFileSync(f.configPath, '{"preferences":{"theme":"dark"}}', 'utf8')
    await f.service.useOfficialLogin()
    expect(fs.readFileSync(f.configPath, 'utf8')).toBe('{\n  "preferences": {\n    "theme": "dark"\n  },\n  "deploymentMode": "1p"\n}')
  })

  it('switches back by changing only the deployment mode and keeps the layout Claude Desktop wrote', async () => {
    const f = fixture()
    await f.service.saveGateway(input)
    const before = JSON.stringify({ deploymentMode: '1p', mcpServers: { example: { command: 'example' } } }, null, 4).replaceAll('\n', '\r\n')
    fs.writeFileSync(f.configPath, before, 'utf8')
    expect(await f.service.useGatewayLogin(input.baseUrl, belongs)).toMatchObject({ outcome: 'switched' })
    expect(fs.readFileSync(f.configPath, 'utf8')).toBe(before.replace('"1p"', '"3p"'))
  })
})

// 读进来不超过上限、改完却超了的那一笔：一个字不写。
describe('Claude Desktop write size limit', () => {
  const limit = 512 * 1024

  it('refuses a save whose rewritten profile would outgrow the limit and writes nothing', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    // Compact on disk, but the save writes it back indented.
    fs.writeFileSync(saved.path, JSON.stringify({ ...read(saved.path), custom: new Array(200_000).fill(0) }), 'utf8')
    const previous = snapshot([saved.path, f.metadataPath, f.configPath, markerPath(f), ...[f.profileDirectory, f.developerDirectory].map((directory) => path.join(directory, 'developer_settings.json'))])
    await expect(f.service.saveGateway({ ...input, apiKey: 'sk-next' })).rejects.toThrow('Claude Desktop 第三方推理配置超过文件大小上限')
    expectSnapshot(previous)
  })

  it('refuses a legacy model repair that would outgrow the limit and writes nothing', async () => {
    const f = fixture()
    const saved = await saveLegacyList(f, ['claude-sonnet-5', 'claude-fable-5', 'claude-opus-5-5'])
    fs.writeFileSync(saved.path, JSON.stringify({ ...read(saved.path), custom: new Array(200_000).fill(0) }), 'utf8')
    const previous = snapshot([saved.path])
    await expect(f.service.repairLegacyModelList([input.baseUrl])).rejects.toThrow('Claude Desktop 第三方推理配置超过文件大小上限')
    expectSnapshot(previous)
  })

  it('refuses a key follow that would outgrow the limit and writes nothing', async () => {
    const f = fixture()
    const saved = await f.service.saveGateway(input)
    const compact = JSON.stringify({ ...read(saved.path), custom: '' })
    fs.writeFileSync(saved.path, compact.replace('"custom":""', `"custom":"${'x'.repeat(limit - compact.length - 4)}"`), 'utf8')
    const previous = snapshot([saved.path])
    await expect(f.service.followKey({ baseUrl: input.baseUrl, from: input.apiKey, to: `${input.apiKey}-longer`, offered: ['claude-opus-5'] })).rejects.toThrow('Claude Desktop 第三方推理配置超过文件大小上限')
    expectSnapshot(previous)
  })

  it('refuses an official login switch that would outgrow the limit and writes nothing', async () => {
    const f = fixture()
    await f.service.saveGateway(input)
    fs.writeFileSync(f.configPath, `{"pad":"${'x'.repeat(limit - 15)}"}`, 'utf8')
    const previous = snapshot([f.configPath])
    await expect(f.service.useOfficialLogin()).rejects.toThrow('Claude Desktop 第三方推理配置超过文件大小上限')
    expectSnapshot(previous)
  })
})
