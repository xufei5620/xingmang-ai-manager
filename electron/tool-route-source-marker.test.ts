import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import type { ProviderId } from './catalog'
import type { NativeConfigInspection } from './config-files'
import { relayProviderBaseUrls } from './relay-sites'
import { createServiceContext } from './system-service-context'
import { ToolConfigOwnershipStore } from './tool-config-ownership'
import { migrateLegacyManualSourceMarkers, parseLegacyManualSourceMarkers } from './tool-route-source-marker'

const codex = { siteId: 'solov', provider: 'codex' } as const
const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-manual-marker-'))
  roots.push(root)
  const directory = path.join(root, 'tool-config-ownership')
  const session = { owner: 'fixture-owner' as string | null, siteId: 'solov', revision: 1 }
  const current: NativeConfigInspection = {
    baseUrl: relayProviderBaseUrls('solov').codex, actualBaseUrl: relayProviderBaseUrls('solov', 'direct').codex,
    exists: true, matchesRelay: true, hasApiKey: true, apiKey: 'fixture-manual-key', model: 'fixture-model',
    files: [{ path: path.join(root, 'config.toml'), exists: true }], dataDirectory: root, dataDirectoryExists: true, updatedAt: null,
  }
  fs.writeFileSync(current.files[0].path, 'original fixture bytes')
  const inspect = vi.fn((_provider: ProviderId) => current)
  const context = createServiceContext(new AppSettingsStore(path.join(root, 'settings.json'), root), {
    managerDataDirectory: root, providerRoots: { userHome: root, codexHome: root },
    getExternalClientAccountId: () => session.owner, getRelaySiteId: () => session.siteId,
    getExternalClientSessionRevision: () => session.revision,
    inspectProviderConfig: inspect,
  })
  const ownershipFile = () => path.join(directory, fs.readdirSync(directory)[0])
  return { current, directory, session, inspect, context, ownershipFile }
}

describe('legacy manual-source marker boundary', () => {
  it('only accepts distinct registered site and active provider pairs, never a write authorization', () => {
    expect(parseLegacyManualSourceMarkers(undefined)).toEqual([])
    expect(parseLegacyManualSourceMarkers([])).toEqual([])
    const both = [codex, { ...codex, siteId: 'solov-api' }]
    expect(parseLegacyManualSourceMarkers(both)).toEqual(both)
    for (const invalid of [
      null, true, codex, [null], new Array(1), [codex, codex], Array(7).fill(codex),
      [{ ...codex, provider: 'gemini' }], [{ ...codex, provider: 'codexDesktop' }],
      [{ ...codex, siteId: 'sub2api' }], [{ ...codex, siteId: 'https://xm.solov.cc' }],
      [{ ...codex, source: 'account' }], [{ ...codex, owner: 'another' }], [Object.create(codex)],
    ]) expect(() => parseLegacyManualSourceMarkers(invalid)).toThrow('来源')
  })

  it('rejects arbitrary additional fields regardless of value', () => {
    fc.assert(fc.property(fc.string().filter((key) => key !== 'siteId' && key !== 'provider'), fc.jsonValue(), (key, value) => {
      expect(() => parseLegacyManualSourceMarkers([{ ...codex, [key]: value }])).toThrow('来源')
    }))
  })

  it('persists only a manual fingerprint and never rewrites the tool or an existing record on repeated reads', async () => {
    const f = fixture()
    const migrate = () => migrateLegacyManualSourceMarkers(f.context, [codex])
    await Promise.all([migrate(), migrate()])
    expect(new ToolConfigOwnershipStore(f.directory).read('codex', f.current, f.session.owner)).toBe('manual')
    const raw = fs.readFileSync(f.ownershipFile(), 'utf8')
    expect(raw).not.toContain(f.current.apiKey)
    expect(raw).not.toContain('fixture-owner')
    expect(fs.readFileSync(f.current.files[0].path, 'utf8')).toBe('original fixture bytes')
    f.current.apiKey = 'changed-outside'
    await migrate()
    expect(fs.readFileSync(f.ownershipFile(), 'utf8')).toBe(raw)
    expect(f.context.configOwnership.read('codex', f.current)).toBe('unknown')
  })

  it.each(['account', 'manual', 'unknown', 'damaged'] as const)('never overwrites a preexisting %s record', async (source) => {
    const f = fixture()
    await f.context.configOwnership.write('codex', f.current, source === 'damaged' ? 'account' : source, f.session.owner)
    if (source === 'damaged') fs.writeFileSync(f.ownershipFile(), '{broken')
    const raw = fs.readFileSync(f.ownershipFile(), 'utf8')
    f.session.owner = 'different-owner'
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    expect(fs.readFileSync(f.ownershipFile(), 'utf8')).toBe(raw)
  })

  it('ignores empty evidence, inactive sites, signed-out requests and stale queued account or site changes', async () => {
    const f = fixture()
    await migrateLegacyManualSourceMarkers(f.context, [])
    await migrateLegacyManualSourceMarkers(f.context, [{ ...codex, siteId: 'solov-api' }])
    const first = migrateLegacyManualSourceMarkers(f.context, [codex])
    f.session.owner = 'different-owner'
    await first
    const second = migrateLegacyManualSourceMarkers(f.context, [codex])
    f.session.siteId = 'solov-api'
    await second
    f.session.siteId = 'solov'
    const third = migrateLegacyManualSourceMarkers(f.context, [codex])
    f.session.revision++
    await third
    f.session.owner = null
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    expect(f.inspect).not.toHaveBeenCalled()
    expect(fs.existsSync(f.directory)).toBe(false)
  })

  it('preserves an active account and protects only the edited version the user chose to keep', async () => {
    const f = fixture()
    const store = f.context.configOwnership
    await store.write('codex', f.current, 'account', f.session.owner, 6)
    const file = f.ownershipFile()
    const original = fs.readFileSync(file, 'utf8')
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    const edited = { ...f.current, actualBaseUrl: f.current.baseUrl }
    f.inspect.mockReturnValue(edited)
    expect(store.read('codex', edited, f.session.owner)).toBe('changed')
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    const migrated = fs.readFileSync(file, 'utf8')
    expect(JSON.parse(migrated)).toEqual({ ...JSON.parse(original), legacyManualIdentity: expect.stringMatching(/^[0-9a-f]{64}$/) })
    const restarted = new ToolConfigOwnershipStore(f.directory)
    expect(restarted.read('codex', edited, f.session.owner)).toBe('manual')
    expect(restarted.read('codex', f.current, f.session.owner)).toBe('account')
    expect(restarted.read('codex', { ...edited, apiKey: 'edited-again' }, f.session.owner)).toBe('changed')
    f.inspect.mockReturnValue({ ...edited, apiKey: 'edited-again' })
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    expect(fs.readFileSync(file, 'utf8')).toBe(migrated)
  })

  it('leaves pending route recovery, malformed identity and other-account records byte-for-byte intact', async () => {
    const f = fixture()
    await f.context.configOwnership.write('codex', f.current, 'account', f.session.owner)
    const file = f.ownershipFile()
    const record = JSON.parse(fs.readFileSync(file, 'utf8'))
    f.inspect.mockReturnValue({ ...f.current, actualBaseUrl: f.current.baseUrl })
    for (const extra of [
      { pendingRoute: {} }, { owner: 'another' }, { identity: 'invalid' }, { version: 1 },
      { templateRevision: -1 }, { unexpected: 'unsupported ownership format' },
    ]) {
      const raw = JSON.stringify({ ...record, ...extra })
      fs.writeFileSync(file, raw)
      await migrateLegacyManualSourceMarkers(f.context, [codex])
      expect(fs.readFileSync(file, 'utf8')).toBe(raw)
      if ('pendingRoute' in extra) expect(f.context.configOwnership.read('codex', f.current, f.session.owner)).not.toBe('account')
    }
  })

  it('leaves mismatched, missing, broken and official configurations alone even with a marker', async () => {
    const f = fixture()
    const before = { ...f.current }
    for (const fields of [
      { actualBaseUrl: relayProviderBaseUrls('solov-api').codex }, { matchesRelay: false }, { hasApiKey: false },
      { exists: false }, { configBroken: true }, { codexAuthBroken: true }, { codexAuthMode: 'chatgpt' },
      { codexProviderShadowed: true }, { codexDeepSeek: true },
    ] as const) {
      f.inspect.mockReturnValue({ ...before, ...fields })
      await migrateLegacyManualSourceMarkers(f.context, [codex])
      expect(fs.existsSync(f.directory)).toBe(false)
    }
  })

  it('allows retriable inspection failures without breaking config reads or accepting unknown sources', async () => {
    const f = fixture()
    f.inspect.mockImplementationOnce(() => { throw new Error('unreadable') })
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    expect(fs.existsSync(f.directory)).toBe(false)
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    expect(f.context.configOwnership.read('codex', f.current)).toBe('manual')
  })

  it('abandons a staged marker if the tool changes before publishing the record', async () => {
    const f = fixture()
    f.inspect.mockReturnValueOnce(f.current).mockReturnValueOnce({ ...f.current, apiKey: 'different-key' })
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    expect(f.inspect).toHaveBeenCalledTimes(2)
    expect(fs.readdirSync(f.directory)).toEqual([])
    expect(f.context.configOwnership.read('codex', f.current)).toBe('unknown')
  })

  it('only migrates the active history site even if both sites have a marker for the same tool', async () => {
    const f = fixture()
    f.session.siteId = 'solov-api'
    f.current.baseUrl = relayProviderBaseUrls('solov-api').codex
    f.current.actualBaseUrl = relayProviderBaseUrls('solov-api', 'direct').codex
    await migrateLegacyManualSourceMarkers(f.context, [codex, { ...codex, siteId: 'solov-api' }])
    expect(f.context.configOwnership.read('codex', f.current)).toBe('manual')
    expect(f.inspect).toHaveBeenCalledTimes(2)
  })

  it('does not overwrite a record that arrived while the marker was being staged', async () => {
    const f = fixture()
    await f.context.configOwnership.write('codex', f.current, 'account', f.session.owner)
    const file = f.ownershipFile()
    const original = fs.readFileSync(file)
    fs.unlinkSync(file)
    f.inspect.mockReturnValueOnce(f.current).mockImplementationOnce(() => {
      fs.writeFileSync(file, original)
      return f.current
    })
    await migrateLegacyManualSourceMarkers(f.context, [codex])
    expect(fs.readFileSync(file)).toEqual(original)
    expect(f.context.configOwnership.read('codex', f.current, f.session.owner)).toBe('account')
  })
})
