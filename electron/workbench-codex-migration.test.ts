import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrcaAdapterLease } from './adapters/orca'
import { inspectProviderConfig, providerConfigPaths } from './config-files'
import { ToolConfigOwnershipStore } from './tool-config-ownership'
import { migrateWorkbenchCodexDeepSeekKey, type WorkbenchCodexMigrationOptions } from './workbench-codex-migration'

const tempRoots: string[] = []
const key = 'sk-syntheticCodexSecret1234'
const replacement = 'sk-syntheticNewerSecret1234'
const reenter = { status: 'reenter', message: '请重新填写 DeepSeek 密钥，或先不动。' }

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

// The released templates at ffbc4206, a7bb7bbb and 8c0e8e8f all used a key-only auth.json.
// Keep the TOML independent of today's writer, including the analytics/otel change.
function legacyConfig(version: '0.2.25' | '0.2.26' | '0.2.27'): string {
  const provider = version === '0.2.26' ? 'deepseek-2' : 'deepseek'
  return [
    `model_provider = "${provider}"`,
    'model = "deepseek-flash"',
    'review_model = "deepseek-flash"',
    'model_reasoning_effort = "high"',
    'approval_policy = "on-request"',
    'sandbox_mode = "workspace-write"',
    'check_for_update_on_startup = false',
    'suppress_unstable_features_warning = true',
    '',
    `[model_providers.${provider}]`,
    'name = "DeepSeek"',
    'base_url = "https://api.deepseek.com"',
    'wire_api = "responses"',
    'requires_openai_auth = true',
    'supports_websockets = false',
    '',
    '[features]',
    'goals = true',
    'prevent_idle_sleep = true',
    'daemon_auto_start = false',
    'instant_interrupt = false',
    'defer_mailbox_preemption = true',
    '',
    '[windows]',
    'sandbox = "unelevated"',
    '',
    ...(version === '0.2.27' ? ['[otel]', 'metrics_exporter = "none"'] : ['[analytics]', 'enabled = false']),
    '',
  ].join('\r\n')
}

async function fixture(version: Parameters<typeof legacyConfig>[0] = '0.2.27') {
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-import-'))
  tempRoots.push(userHome)
  const roots = { userHome, codexHome: path.join(userHome, '.codex') }
  fs.mkdirSync(roots.codexHome)
  const [toml, auth] = providerConfigPaths('codex', roots)
  fs.writeFileSync(toml, legacyConfig(version))
  fs.writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: key }, null, 2) + '\n')
  const ownershipDirectory = path.join(userHome, 'tool-config-ownership')
  const ownership = new ToolConfigOwnershipStore(ownershipDirectory)
  const record = (source: 'manual' | 'account' | 'unknown' = 'manual') =>
    ownership.write('codex', inspectProviderConfig('codex', roots), source, 'test-owner')
  await record()
  const snapshot = () => fs.readdirSync(roots.codexHome).sort().map(file =>
    [file, fs.readFileSync(path.join(roots.codexHome, file))])
  const edit = (before: string, after: string) => fs.writeFileSync(toml, fs.readFileSync(toml, 'utf8').replace(before, after))
  let lease: OrcaAdapterLease | null = { siteId: 'xm', userId: 1742, sessionRevision: 9 }
  const setLease = (next: OrcaAdapterLease | null) => { lease = next }
  const showMessageBox = vi.fn<WorkbenchCodexMigrationOptions['showMessageBox']>(async () => ({ response: 1 }))
  const saveOwnKey = vi.fn<WorkbenchCodexMigrationOptions['saveOwnKey']>(async (_owner, _key, isCurrent) => {
    if (!isCurrent()) throw new Error('stale')
    return { ownKeyConfigured: true }
  })
  const options = { roots, ownership, currentLease: () => lease, showMessageBox, saveOwnKey }
  const run = () => migrateWorkbenchCodexDeepSeekKey(options)
  return { run, record, snapshot, edit, setLease, auth, ownershipDirectory, showMessageBox, saveOwnKey }
}

describe('Codex DeepSeek import for the workbench', () => {
  it.each(['0.2.25', '0.2.26', '0.2.27'] as const)('confirms only the masked suffix and leaves %s byte-for-byte intact', async version => {
    const f = await fixture(version)
    const before = f.snapshot()
    await expect(f.run()).resolves.toEqual({ status: 'imported' })
    expect(f.showMessageBox).toHaveBeenCalledTimes(1)
    const [box] = f.showMessageBox.mock.calls[0]
    expect(box).toMatchObject({ buttons: ['先不动', '确认导入'], defaultId: 0, cancelId: 0 })
    expect(box.detail).toContain('星芒账号')
    expect(box.detail).toContain('1742')
    expect(box.detail).toContain('****1234')
    expect(JSON.stringify(box)).not.toContain('synthetic')
    expect(f.saveOwnKey).toHaveBeenCalledExactlyOnceWith(
      { realmId: 'xm-account', userId: '1742' }, key, expect.any(Function),
    )
    expect(f.snapshot()).toEqual(before)
  })

  it.each([
    { auth_mode: 'apikey' },
    { auth_mode: 'apikey', tokens: null, last_refresh: null },
    { auth_mode: null, tokens: null, last_refresh: null },
  ])('imports a key with Codex login metadata without rewriting auth.json (case %#)', async fields => {
    const f = await fixture()
    fs.writeFileSync(f.auth, JSON.stringify({ OPENAI_API_KEY: key, ...fields }))
    const before = f.snapshot()
    await expect(f.run()).resolves.toEqual({ status: 'imported' })
    expect(f.showMessageBox).toHaveBeenCalledTimes(1)
    expect(f.saveOwnKey).toHaveBeenCalledExactlyOnceWith(
      { realmId: 'xm-account', userId: '1742' }, key, expect.any(Function),
    )
    expect(f.snapshot()).toEqual(before)
  })

  it('binds a historical account separately even when the numeric user ID is the same', async () => {
    const f = await fixture()
    f.setLease({ siteId: 'api', userId: 1742, sessionRevision: 9 })
    await expect(f.run()).resolves.toEqual({ status: 'imported' })
    expect(f.showMessageBox.mock.calls[0][0].detail).toContain('历史账号')
    expect(f.saveOwnKey.mock.calls[0][0]).toEqual({ realmId: 'api-account', userId: '1742' })
  })

  it.each([['deepseek-flash', 'deepseek-v4-pro'], ['workspace-write', 'read-only']])(
    'accepts an unrelated edit to %s without undoing it', async (from, to) => {
      const f = await fixture()
      f.edit(from, to)
      const before = f.snapshot()
      await expect(f.run()).resolves.toEqual({ status: 'imported' })
      expect(f.snapshot()).toEqual(before)
    })

  it.each([
    ['model_provider = ', 'cli_auth_credentials_store = "keyring"\nmodel_provider = '],
    ['model_provider = ', 'forced_login_method = "chatgpt"\nmodel_provider = '],
    ['model_provider = ', 'profile = "other"\nmodel_provider = '],
    ['requires_openai_auth = true', 'requires_openai_auth = false'],
  ])('declines an inactive DeepSeek credential before prompting (%s to %s)', async (from, to) => {
    const f = await fixture()
    f.edit(from, to)
    const before = f.snapshot()
    await expect(f.run()).resolves.toEqual(reenter)
    expect(f.showMessageBox).not.toHaveBeenCalled()
    expect(f.saveOwnKey).not.toHaveBeenCalled()
    expect(f.snapshot()).toEqual(before)
  })

  it.each(['confirmation', 'commit'])('checks the active profile again at %s', async stage => {
    const f = await fixture()
    const change = () => {
      f.edit('model_provider = "deepseek"', 'model_provider = "renamed"')
      f.edit('[model_providers.deepseek]', '[model_providers.renamed]')
    }
    const checks: boolean[] = []
    if (stage === 'confirmation') f.showMessageBox.mockImplementation(async () => {
      change()
      return { response: 1 }
    })
    else f.saveOwnKey.mockImplementation(async (_owner, _key, current) => {
      checks.push(current())
      change()
      checks.push(current())
      return { ownKeyConfigured: checks[1] }
    })
    await expect(f.run()).resolves.toEqual(reenter)
    if (stage === 'confirmation') expect(f.saveOwnKey).not.toHaveBeenCalled()
    else expect(checks).toEqual([true, false])
  })

  it.each([0, -1, 2])('does not treat native response %i as consent', async response => {
    const f = await fixture()
    f.showMessageBox.mockResolvedValue({ response })
    const before = f.snapshot()
    await expect(f.run()).resolves.toEqual({ status: 'skipped' })
    expect(f.saveOwnKey).not.toHaveBeenCalled()
    expect(f.snapshot()).toEqual(before)
  })

  it.each(['account', 'unknown'] as const)('rejects %s ownership before asking', async source => {
    const f = await fixture()
    await f.record(source)
    await expect(f.run()).resolves.toEqual(reenter)
    expect(f.showMessageBox).not.toHaveBeenCalled()
    expect(f.saveOwnKey).not.toHaveBeenCalled()
  })

  it.each(['missing ownership', 'broken ownership', 'hard-linked auth'])('rejects %s without repairing anything', async change => {
    const f = await fixture()
    const file = path.join(f.ownershipDirectory, fs.readdirSync(f.ownershipDirectory)[0])
    if (change === 'missing ownership') fs.unlinkSync(file)
    if (change === 'broken ownership') fs.writeFileSync(file, '{')
    if (change === 'hard-linked auth') fs.linkSync(f.auth, path.join(path.dirname(f.auth), 'other.json'))
    const before = f.snapshot()
    await expect(f.run()).resolves.toEqual(reenter)
    expect(f.showMessageBox).not.toHaveBeenCalled()
    expect(f.saveOwnKey).not.toHaveBeenCalled()
    expect(f.snapshot()).toEqual(before)
  })

  it('never opens a dialog or a store for invalid random account IDs and revisions', async () => {
    const f = await fixture()
    const invalid = fc.oneof(fc.integer({ max: -1 }), fc.constantFrom(NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 0.5))
    await fc.assert(fc.asyncProperty(invalid, fc.boolean(), async (value, badId) => {
      f.setLease({ siteId: 'xm', userId: badId ? value : 1742, sessionRevision: badId ? 9 : value })
      expect(await f.run()).toEqual(reenter)
    }))
    expect(f.showMessageBox).not.toHaveBeenCalled()
    expect(f.saveOwnKey).not.toHaveBeenCalled()
  })

  it.each([
    'experimental_bearer_token = "another-secret"', 'env_key = "OTHER_KEY"',
    'http_headers = { Authorization = "Bearer another-secret" }', 'api_key = "another-secret"', `name = "${key}"`,
  ])('rejects a credential-bearing connection even when the ownership digest still matches (case %#)', async line => {
    const f = await fixture()
    f.edit('name = "DeepSeek"', line)
    const before = f.snapshot()
    await expect(f.run()).resolves.toEqual(reenter)
    expect(f.showMessageBox).not.toHaveBeenCalled()
    expect(f.saveOwnKey).not.toHaveBeenCalled()
    expect(f.snapshot()).toEqual(before)
  })

  it.each([
    { auth_mode: 'chatgpt' },
    { tokens: { refresh_token: 'another-secret' } },
    { last_refresh: '2026-12-01T00:00:00Z' },
    { unknown: null },
  ])('declines conflicting or unknown auth fields before prompting (case %#)', async fields => {
    const f = await fixture()
    fs.writeFileSync(f.auth, JSON.stringify({ OPENAI_API_KEY: key, ...fields }))
    const before = f.snapshot()
    await expect(f.run()).resolves.toEqual(reenter)
    expect(f.showMessageBox).not.toHaveBeenCalled()
    expect(f.saveOwnKey).not.toHaveBeenCalled()
    expect(f.snapshot()).toEqual(before)
  })

  it.each(['another host', 'changed address', 'changed key', 'malformed key', 'mixed login', 'duplicate key'])(
    'does not offer an import for %s', async scenario => {
      const f = await fixture()
      switch (scenario) {
        case 'another host':
          f.edit('api.deepseek.com', 'api.deepseek.com.example.invalid')
          await f.record()
          break
        case 'changed address': f.edit('api.deepseek.com', 'api.deepseek.com/v1'); break
        case 'changed key': fs.writeFileSync(f.auth, JSON.stringify({ OPENAI_API_KEY: replacement })); break
        case 'malformed key':
          fs.writeFileSync(f.auth, JSON.stringify({ OPENAI_API_KEY: 'tiny' }))
          await f.record()
          break
        case 'mixed login':
          fs.writeFileSync(f.auth, JSON.stringify({ OPENAI_API_KEY: key, tokens: { id_token: 'a', access_token: 'b' } }))
          break
        case 'duplicate key':
          fs.writeFileSync(f.auth, `{"OPENAI_API_KEY":"ignored","OPENAI_API_KEY":"${key}"}`)
          break
      }
      const before = f.snapshot()
      await expect(f.run()).resolves.toEqual(reenter)
      expect(f.showMessageBox).not.toHaveBeenCalled()
      expect(f.saveOwnKey).not.toHaveBeenCalled()
      expect(f.snapshot()).toEqual(before)
    })

  it.each([
    null, { siteId: 'xm', userId: 1743, sessionRevision: 9 },
    { siteId: 'api', userId: 1742, sessionRevision: 9 }, { siteId: 'xm', userId: 1742, sessionRevision: 10 },
  ] as const)('rejects a changed login while confirming (%j)', async next => {
    const f = await fixture()
    f.showMessageBox.mockImplementation(async () => {
      f.setLease(next)
      return { response: 1 }
    })
    await expect(f.run()).resolves.toEqual(reenter)
    expect(f.saveOwnKey).not.toHaveBeenCalled()
  })

  it.each(['renewed manual digest', 'changed source', 'inline credentials'])('re-reads %s after confirmation', async change => {
    const f = await fixture()
    f.showMessageBox.mockImplementation(async () => {
      if (change === 'renewed manual digest') {
        fs.writeFileSync(f.auth, JSON.stringify({ OPENAI_API_KEY: replacement }))
        await f.record()
      } else if (change === 'changed source') await f.record('unknown')
      else f.edit('name = "DeepSeek"', 'env_key = "OTHER"')
      return { response: 1 }
    })
    await expect(f.run()).resolves.toEqual(reenter)
    expect(f.saveOwnKey).not.toHaveBeenCalled()
  })

  it.each(['login', 'config'])('invalidates the Harness commit guard when %s changes while saving', async change => {
    const f = await fixture()
    const checks: boolean[] = []
    f.saveOwnKey.mockImplementation(async (_owner, secret, isCurrent) => {
      checks.push(isCurrent())
      if (change === 'login') f.setLease(null)
      else f.edit('api.deepseek.com', 'api.deepseek.com/v1')
      checks.push(isCurrent())
      throw new Error(secret)
    })
    await expect(f.run()).resolves.toEqual(reenter)
    expect(checks).toEqual([true, false])
  })
})
