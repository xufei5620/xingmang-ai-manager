import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { activeProviderIds, type ProviderId } from './catalog'
import {
  applyProviderRouteFollow, inspectProviderConfig, planProviderRouteFollow, providerConfigPaths, saveProviderConfig,
} from './config-files'
import { relayProviderBaseUrls } from './relay-sites'
import { ToolConfigOwnershipStore, toolConfigIdentity } from './tool-config-ownership'
import { beginToolRouteRecovery, recoverPendingToolRoutes } from './tool-route-recovery'

const directories: string[] = []
const owner = JSON.stringify(['solov', 7])
const apiKey = 'sk-private-recovery-fixture'
const primary = relayProviderBaseUrls('solov', 'primary')
const direct = relayProviderBaseUrls('solov', 'direct')

async function fixture(provider: ProviderId = 'codex') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-tr-'))
  directories.push(root)
  const providerRoots = { userHome: root, codexHome: path.join(root, '.codex') }
  const directory = path.join(root, 'tool-config-ownership')
  const configOwnership = new ToolConfigOwnershipStore(directory)
  const files = providerConfigPaths(provider, providerRoots)
  if (provider === 'codex') {
    fs.mkdirSync(providerRoots.codexHome)
    fs.writeFileSync(files[0], [
      '\uFEFFmodel_provider = "mine"', 'model = "fixture-model"', '# 客户的注释', '[model_providers.mine]',
      'base_url = "' + primary.codex + '"', 'wire_api = "responses"', '',
    ].join('\r\n'))
    fs.writeFileSync(files[1], JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: apiKey }))
  } else {
    saveProviderConfig(provider, apiKey, 'fixture-model', 'reset', providerRoots, {}, primary)
  }
  const read = () => inspectProviderConfig(provider, providerRoots, direct)
  const before = read()
  await configOwnership.write(provider, before, 'account', owner, 3)
  const record = path.join(directory, fs.readdirSync(directory)[0])
  const target = direct[provider]
  const plan = planProviderRouteFollow(provider, 'solov', target, providerRoots)
  if (plan.status !== 'rewrite') throw new Error('Expected a route rewrite')
  const options = { configOwnership, providerRoots, provider, owner, before, target, plan }
  const source = () => configOwnership.read(provider, read(), owner)
  const restart = () => recoverPendingToolRoutes(root, providerRoots)
  const apply = () => applyProviderRouteFollow(provider, plan, providerRoots)
  const bytes = () => files.map((file) => fs.readFileSync(file))
  return { ...options, options, root, directory, record, source, restart, read, apply, files, bytes }
}

afterEach(() => {
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('interrupted route ownership changes', () => {
  it.each(activeProviderIds)('recovers the exact original or targeted %s files once without rewriting them', async (provider) => {
    for (const applied of [false, true]) {
      const f = await fixture(provider)
      await beginToolRouteRecovery(f.options)
      expect(f.source()).toBe('manual')
      const raw = fs.readFileSync(f.record, 'utf8')
      expect(JSON.parse(raw)).toMatchObject({ version: 2, source: 'manual', provider })
      expect(raw).not.toContain(apiKey)
      expect(raw).not.toContain(path.basename(f.root))
      expect(raw).not.toContain(primary[provider])
      expect(fs.readdirSync(f.directory)).toEqual([path.basename(f.record)])
      if (applied) f.apply()
      const bytes = f.bytes()
      expect(await f.restart()).toEqual({ restored: [provider], protected: [] })
      expect(f.bytes()).toEqual(bytes)
      expect(f.source()).toBe('account')
      expect(f.configOwnership.read(provider, f.read(), JSON.stringify(['solov-api', 7]))).toBe('unknown')
      expect(f.configOwnership.templateRevision(provider, f.read())).toBe(3)
      expect(await f.restart()).toEqual({ restored: [], protected: [] })
    }
  })

  it('keeps interrupted merges protected unless every original byte is present', async () => {
    const f = await fixture()
    const merge = { ...f.options, plan: undefined }
    await beginToolRouteRecovery(merge)
    expect(await f.restart()).toEqual({ restored: ['codex'], protected: [] })
    await beginToolRouteRecovery(merge)
    saveProviderConfig('codex', apiKey, f.before.model, 'merge', f.providerRoots, {}, direct)
    const bytes = f.bytes()
    expect(await f.restart()).toEqual({ restored: [], protected: ['codex'] })
    expect(f.source()).not.toBe('account')
    expect(f.bytes()).toEqual(bytes)
  })

  it.each(['manual', 'unknown', 'absent', 'other owner', 'stale identity', 'legacy'] as const)('never acquires consent from %s', async (reason) => {
    const f = await fixture()
    const { configOwnership, provider, before, record } = f
    if (reason === 'manual' || reason === 'unknown') await configOwnership.write(provider, before, reason)
    if (reason === 'absent') fs.rmSync(record)
    if (reason === 'other owner') await configOwnership.write(provider, before, 'account', 'another-owner')
    if (reason === 'stale identity') await configOwnership.write(provider, { ...before, apiKey: 'sk-other' }, 'account', owner)
    if (reason === 'legacy') fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), version: 1 }))
    const original = fs.existsSync(record) ? fs.readFileSync(record) : null
    await expect(beginToolRouteRecovery(f.options)).rejects.toThrow()
    expect(await f.restart()).toEqual({ restored: [], protected: [] })
    expect(fs.existsSync(record) ? fs.readFileSync(record) : null).toEqual(original)
  })

  it('restores the old binding on an untouched revert and never grants consent to the reverted original', async () => {
    const f = await fixture()
    const previous = { ...f.before, actualBaseUrl: f.target }
    await f.configOwnership.write(f.provider, previous, 'account', owner)
    await expect(beginToolRouteRecovery(f.options)).rejects.toThrow()
    const reverted = { ...f.options, revertIdentity: toolConfigIdentity(f.before) }
    await beginToolRouteRecovery(reverted)
    expect(await f.restart()).toEqual({ restored: ['codex'], protected: [] })
    expect(f.source()).toBe('changed')
    await beginToolRouteRecovery(reverted)
    f.apply()
    expect(await f.restart()).toEqual({ restored: ['codex'], protected: [] })
    expect(f.source()).toBe('account')
    await f.configOwnership.write(f.provider, { ...previous, apiKey: 'sk-other' }, 'account', owner)
    fs.writeFileSync(f.plan.file, f.plan.original)
    await expect(beginToolRouteRecovery(reverted)).rejects.toThrow()
  })

  it('does not revive a legacy manual choice on either side of a route change', async () => {
    const f = await fixture()
    const previous = { ...f.before, actualBaseUrl: f.target }
    await f.configOwnership.rememberLegacyManualIfMissing(f.provider, previous, owner, () => previous)
    await expect(beginToolRouteRecovery(f.options)).rejects.toThrow()
    await f.configOwnership.write(f.provider, previous, 'account', owner)
    await f.configOwnership.rememberLegacyManualIfMissing(f.provider, f.before, owner, f.read)
    await expect(beginToolRouteRecovery({ ...f.options, revertIdentity: toolConfigIdentity(f.before) })).rejects.toThrow()
    expect(f.source()).toBe('manual')
  })

  it('keeps new manual choices even when they reuse the identical key and address', async () => {
    const f = await fixture()
    const pending = await beginToolRouteRecovery(f.options)
    await f.configOwnership.write('codex', f.before, 'manual')
    expect(() => pending.assertPending()).toThrow()
    await expect(pending.restore()).rejects.toThrow()
    expect(await f.restart()).toEqual({ restored: [], protected: [] })
    expect(f.source()).toBe('manual')
  })

  it('checks both files and the pending record again before committing a successful readback', async () => {
    const f = await fixture()
    const pending = await beginToolRouteRecovery(f.options)
    pending.assertPending()
    f.apply()
    const after = f.read()
    const raw = fs.readFileSync(f.files[1])
    await expect(pending.commit(after, 3, () => fs.appendFileSync(f.files[1], '\n'))).rejects.toThrow()
    expect(f.source()).not.toBe('account')
    expect(await f.restart()).toEqual({ restored: [], protected: ['codex'] })
    fs.writeFileSync(f.files[1], raw)
    await f.configOwnership.write('codex', after, 'manual')
    await expect(pending.commit(after, 3)).rejects.toThrow()
    expect(f.source()).toBe('manual')
  })

  it('refuses an unsafe file link or a missing file and still recovers another provider', async () => {
    const f = await fixture()
    const [settings] = providerConfigPaths('claude', f.providerRoots)
    fs.mkdirSync(path.dirname(settings))
    fs.writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: primary.claude, ANTHROPIC_AUTH_TOKEN: apiKey } }))
    const before = inspectProviderConfig('claude', f.providerRoots)
    await f.configOwnership.write('claude', before, 'account', owner)
    await beginToolRouteRecovery({ ...f.options, provider: 'claude', target: direct.claude, plan: undefined, before })
    await beginToolRouteRecovery(f.options)
    const copy = path.join(f.root, 'auth-copy')
    fs.linkSync(f.files[1], copy)
    expect(await f.restart()).toEqual({ restored: ['claude'], protected: ['codex'] })
    fs.unlinkSync(f.files[1])
    expect(await f.restart()).toEqual({ restored: [], protected: ['codex'] })
    expect(fs.existsSync(f.files[1])).toBe(false)
  })

  it('refuses records copied to a different trusted root, even when both files are identical', async () => {
    const f = await fixture()
    const other = await fixture()
    await beginToolRouteRecovery(f.options)
    fs.copyFileSync(f.record, other.record)
    expect(await other.restart()).toEqual({ restored: [], protected: ['codex'] })
    expect(other.source()).not.toBe('account')
  })

  it.each(['codex', 'grok'] as const)('does not treat a missing or installer-only %s config as fresh consent while recovery is pending', async (provider) => {
    const f = await fixture(provider)
    await beginToolRouteRecovery(f.options)
    if (provider === 'grok') fs.writeFileSync(f.files[0], '[cli]\ninstaller = "npm"\n')
    else for (const file of f.files) fs.unlinkSync(file)
    expect(await f.restart()).toEqual({ restored: [], protected: [provider] })
    expect(f.source()).toBe('unknown')
    fs.unlinkSync(f.record)
    expect(f.source()).toBe('missing')
  })

  it('preserves damaged or injected recovery records without adopting a new owner or a supplied path', async () => {
    const f = await fixture()
    await beginToolRouteRecovery(f.options)
    const raw = fs.readFileSync(f.record, 'utf8')
    const record = JSON.parse(raw)
    const { pendingRoute } = record
    for (const damaged of [
      raw.slice(0, -10),
      JSON.stringify({ ...record, provider: 'grok' }),
      JSON.stringify({ ...record, version: 3 }),
      JSON.stringify({ ...record, templateRevision: 42 }),
      JSON.stringify({ ...record, pendingRoute: { ...pendingRoute, owner: 'another-owner' } }),
      JSON.stringify({ ...record, pendingRoute: { ...pendingRoute, file: path.join(f.root, 'injected') } }),
      JSON.stringify({ ...record, pendingRoute: { ...pendingRoute, targetIdentity: pendingRoute.previousIdentity } }),
    ]) {
      fs.writeFileSync(f.record, damaged)
      expect(await f.restart()).toEqual({ restored: [], protected: ['codex'] })
      expect(fs.readFileSync(f.record, 'utf8')).toBe(damaged)
    }
  })

  it('never accepts the original or rewritten pair with random extra bytes in either file', async () => {
    const f = await fixture()
    await beginToolRouteRecovery(f.options)
    const raw = fs.readFileSync(f.record)
    const auth = fs.readFileSync(f.files[1])
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.uint8Array({ minLength: 1, maxLength: 32 }),
      async (applied, changedAuth, extra) => {
        const config = Buffer.from(applied ? f.plan.content : f.plan.original)
        fs.writeFileSync(f.files[0], changedAuth ? config : Buffer.concat([config, extra]))
        fs.writeFileSync(f.files[1], changedAuth ? Buffer.concat([auth, extra]) : auth)
        const before = f.bytes()
        expect(await f.restart()).toEqual({ restored: [], protected: ['codex'] })
        expect(fs.readFileSync(f.record)).toEqual(raw)
        expect(f.bytes()).toEqual(before)
      }), { numRuns: 12 })
  })
})
