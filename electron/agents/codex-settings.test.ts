import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inspectProviderConfig } from '../config-files'
import { MAX_NATIVE_CONFIG_BYTES, providerConfigPaths } from '../config-files-context'
import * as safeLocalData from '../safe-local-data'
import { createMacCodexSettings, readToolSettings } from './codex-settings'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const userHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mac-codex-settings-'))
  directories.push(userHome)
  const codexHome = path.join(userHome, '.codex')
  const userData = path.join(userHome, 'data')
  const roots = { userHome, codexHome }
  const config = path.join(codexHome, 'config.toml')
  const auth = path.join(codexHome, 'auth.json')
  fs.mkdirSync(codexHome)
  fs.mkdirSync(userData)
  let time = 100
  const create = () => createMacCodexSettings(userData, roots, () => time)
  function save(model = 'model-a', address = 'https://one.invalid/v1', key = 'fixture-alpha-suffix') {
    fs.writeFileSync(config, [
      'model_provider = "Example"',
      `model = "${model}"`,
      '[model_providers.Example]',
      `base_url = "${address}"`,
    ].join('\n'))
    fs.writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: key }))
  }
  return { create, observe: create(), save, roots, config, auth, userData, at: (value: number) => { time = value } }
}

describe('Mac Codex settings observations', () => {
  it.each(['claude', 'grok'] as const)('reads the actual %s settings without attaching a Codex identity', provider => {
    const app = fixture()
    const [file] = providerConfigPaths(provider, app.roots)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const absent = readToolSettings(provider, app.roots)
    fs.writeFileSync(file, provider === 'claude' ? '{"model":"fixture"}' : 'model = "fixture"')
    const saved = readToolSettings(provider, app.roots)
    expect(saved?.fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(saved?.fingerprint).not.toBe(absent?.fingerprint)
    expect(saved?.effectiveFingerprint).toBeUndefined()
    app.save()
    expect(readToolSettings(provider, app.roots)?.fingerprint).toBe(saved?.fingerprint)
    expect(JSON.stringify(saved)).not.toContain('fixture')
  })

  it('keeps a pending restart from the previous single-change format until a fresh launch', async () => {
    const app = fixture()
    app.save()
    const effectiveFingerprint = readToolSettings('codex', app.roots)?.effectiveFingerprint
    const file = path.join(app.userData, 'mac-codex-settings.json')
    fs.writeFileSync(file, JSON.stringify({ effectiveFingerprint, oldAt: 40, newAt: 60, lastSeen: 80 }))
    expect(await app.observe(30)).toBe('outdated')
    expect(await app.observe(50)).toBe('unknown')
    expect(await app.observe(70)).toBe('current')
  })

  it('does not persist a non-digest or accept a damaged earlier observation', async () => {
    const app = fixture()
    app.save()
    const file = path.join(app.userData, 'mac-codex-settings.json')
    await app.observe()
    const before = fs.readFileSync(file, 'utf8')
    const reading = { ...readToolSettings('codex', app.roots)!, loginFingerprint: 'fixture-person', start: 120, end: 130 }
    expect(await app.observe(110, reading)).toBe('unknown')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(before), earlier: [{ effectiveFingerprint: 'fixture-person' }] }))
    app.at(200)
    app.save('model-b')
    expect(await app.observe(10)).toBe('unknown')
    expect(fs.readFileSync(file, 'utf8')).not.toContain('fixture-person')
  })

  it('keeps a conditional hint if neither official login identifies its owner', async () => {
    const app = fixture()
    const login = (revision: number) => fs.writeFileSync(app.auth, JSON.stringify({
      auth_mode: 'chatgpt', tokens: { id_token: 'mock-' + revision, access_token: 'mock-' + revision },
    }))
    login(1)
    await app.observe()
    app.at(200)
    expect(await app.observe(120)).toBe('current')
    login(2)
    expect(await app.observe(120)).toBe('unknown')
    app.at(300)
    expect(await app.create()(120)).toBe('unknown')
    expect(await app.observe(220)).toBe('current')
    expect(fs.readFileSync(path.join(app.userData, 'mac-codex-settings.json'), 'utf8')).not.toContain('mock-')
  })

  it('treats the loss of a known identity as uncertain even if a refresh lands before open', async () => {
    const app = fixture()
    const login = (account?: string) => fs.writeFileSync(app.auth, JSON.stringify({
      tokens: { account_id: account, id_token: 'mock-id', access_token: 'mock-access' },
    }))
    login('workspace')
    await app.observe()
    app.at(200)
    login()
    await app.observe()
    app.at(300)
    expect(await app.create()(110)).toBe('unknown')
    expect(await app.observe(210)).toBe('current')
  })

  it('bounds repeated changes and stores only digests and observation times with random identities', async () => {
    const app = fixture()
    const file = path.join(app.userData, 'mac-codex-settings.json')
    let time = 1_800_000_000_000
    await fc.assert(fc.asyncProperty(fc.uuid(), async marker => {
      time += 100
      app.at(time)
      fs.writeFileSync(app.config, 'model = "model-' + time + '-' + marker + '"\n')
      fs.writeFileSync(app.auth, JSON.stringify({
        tokens: { account_id: marker, id_token: 'mock-id', access_token: 'mock-access' },
      }))
      await app.observe()
      const stored = fs.readFileSync(file, 'utf8')
      expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(1024)
      expect(stored).not.toContain(marker)
      expect(stored).not.toContain('mock-')
      const saved = JSON.parse(stored)
      expect(saved.loginFingerprint).toMatch(/^[a-f0-9]{64}$/)
      app.at(time + 50)
      expect(await app.create()(time + 1)).toBe('current')
    }), { numRuns: 7 })
    expect(await app.observe(1)).toBe('unknown')
  })

  it('distinguishes an official account change from a renewal across restarts without saving identity text', async () => {
    const app = fixture()
    const login = (account: string, revision: number) => {
      const payload = Buffer.from(JSON.stringify({ sub: 'fixture-person', iat: revision })).toString('base64url')
      fs.writeFileSync(app.auth, JSON.stringify({
        auth_mode: 'chatgpt', tokens: { account_id: account, id_token: 'test.' + payload + '.mock', access_token: 'fixture-' + revision },
      }))
    }
    login('workspace-first', 1)
    await app.observe()
    app.at(200)
    login('workspace-first', 2)
    expect(await app.create()(120)).toBe('current')
    app.at(300)
    login('workspace-second', 3)
    expect(await app.observe(120)).toBe('unknown')
    app.at(400)
    login('workspace-second', 4)
    expect(await app.create()(120)).toBe('unknown')
    expect(await app.observe(320)).toBe('current')
    const text = fs.readFileSync(path.join(app.userData, 'mac-codex-settings.json'), 'utf8')
    expect(text).not.toMatch(/workspace-|fixture-|test\.|mock/)
    expect(await app.observe('stopped')).toBe('current')
  })

  it('distinguishes two people in the same workspace and keeps a real model change pending', async () => {
    const app = fixture()
    const login = (person: string) => {
      const payload = Buffer.from(JSON.stringify({ sub: person })).toString('base64url')
      fs.writeFileSync(app.auth, JSON.stringify({
        tokens: { account_id: 'shared', id_token: 'test.' + payload + '.mock', access_token: 'fixture' },
      }))
    }
    login('person-first')
    await app.observe()
    app.at(200)
    login('person-second')
    expect(await app.observe(110)).toBe('unknown')
    app.at(300)
    fs.writeFileSync(app.config, 'model = "model-b"\n')
    expect(await app.observe(110)).toBe('outdated')
    app.at(400)
    login('person-third')
    expect(await app.observe(110)).toBe('outdated')
    expect(await app.observe(320)).toBe('unknown')
  })

  it('compares the final model with the one observed for each running copy', async () => {
    const app = fixture()
    app.save('model-a')
    await app.observe()
    app.at(200)
    expect(await app.observe(120)).toBe('current')
    app.at(300)
    app.save('model-b')
    expect(await app.observe(120)).toBe('outdated')
    app.at(400)
    await app.observe()
    app.at(500)
    app.save('model-a')
    expect(await app.create()(120)).toBe('current')
    expect(await app.observe(320)).toBe('outdated')
    expect(await app.observe(450)).toBe('unknown')
    app.at(600)
    expect(await app.observe(510)).toBe('current')
    app.save('model-a', 'https://other.invalid/v1')
    expect(await app.observe(120)).toBe('outdated')
  })

  it('keeps the conditional hint for a window predating the first observation after restoring the model', async () => {
    const app = fixture()
    app.save('model-a')
    expect(await app.observe(99)).toBe('unknown')
    app.at(200)
    await app.observe()
    app.at(300)
    app.save('model-b')
    expect(await app.observe(99)).toBe('outdated')
    app.at(400)
    app.save('model-a')
    const reopened = app.create()
    expect(await reopened(99)).toBe('unknown')
    expect(await reopened(100)).toBe('current')
    expect(await reopened(150)).toBe('current')
  })

  it('does not mistake a previous format digest for a change to the files', async () => {
    const app = fixture()
    app.save()
    const file = path.join(app.userData, 'mac-codex-settings.json')
    fs.writeFileSync(file, JSON.stringify({ rawFingerprint: 'a'.repeat(64), lastSeen: 50, oldAt: 0, newAt: 40 }))
    expect(await app.observe(20)).toBe('unknown')
    app.at(150)
    expect(await app.create()(101)).toBe('current')
    app.save('model-b')
    expect(await app.observe(101)).toBe('outdated')
  })

  it('retires a pending change as soon as Codex is observed to have stopped', async () => {
    const app = fixture()
    app.save()
    await app.observe()
    app.at(200)
    app.save('model-b')
    expect(await app.observe(10)).toBe('outdated')
    app.at(300)
    expect(await app.observe('stopped')).toBe('current')
    const stored = JSON.parse(fs.readFileSync(path.join(app.userData, 'mac-codex-settings.json'), 'utf8'))
    expect(stored.oldAt).toBe(0)
    expect(await app.create()(10)).not.toBe('outdated')
  })

  it.each(['experimental_bearer_token', 'env_key'])('notices changes to the selected connection %s without exposing its content', async (field) => {
    const app = fixture()
    const save = (value: string) => {
      app.save()
      fs.appendFileSync(app.config, `\n${field} = "${value}"\n`)
    }
    save('fixture-value-a')
    await app.observe()
    app.at(200)
    save('fixture-value-b')
    const status = await app.create()(10)
    expect(status).toBe('outdated')
    const stored = fs.readFileSync(path.join(app.userData, 'mac-codex-settings.json'), 'utf8')
    expect(stored).not.toContain('fixture-value')
  })

  it('only blocks a process known to predate a real change, even after recreating the service', async () => {
    const app = fixture()
    app.save()
    expect(inspectProviderConfig('codex', app.roots).model).toBe('model-a')
    await app.observe()
    app.at(200)
    await app.observe()
    app.at(300)
    app.save('model-b')
    expect(await app.observe(199)).toBe('outdated')
    const reopened = app.create()
    app.at(400)
    expect(await reopened(200)).toBe('unknown')
    expect(await reopened(250)).toBe('unknown')
    expect(await reopened(300)).toBe('current')
    expect(await reopened(301)).toBe('current')
    expect(await reopened(199)).toBe('outdated')
  })

  it('ignores comments, timestamps, unrelated settings and inactive providers', async () => {
    const app = fixture()
    app.save()
    expect(await app.observe(1)).toBe('unknown')
    app.at(200)
    app.save()
    fs.utimesSync(app.auth, 1000, 1000)
    expect(await app.observe(1)).toBe('unknown')
    expect(await app.observe(101)).toBe('current')
    app.at(250)
    fs.appendFileSync(app.config, '\n# note\n[unrelated]\nvalue = true\n')
    expect(await app.observe(101)).toBe('current')
    fs.appendFileSync(app.config, '\n[model_providers.Other]\nbase_url = "https://other.invalid"\n')
    expect(await app.observe(101)).toBe('current')
    app.at(300)
    app.save('model-b')
    expect(await app.observe(101)).toBe('outdated')
    app.at(400)
    app.save('model-b')
    expect(await app.observe(301)).toBe('current')
  })

  it('ignores a new comment-only file but detects first setup and removal', async () => {
    const app = fixture()
    expect(await app.observe(1)).toBe('unknown')
    app.at(150)
    fs.writeFileSync(app.config, '# a comment')
    expect(await app.observe(1)).toBe('unknown')
    expect(await app.observe(101)).toBe('current')
    app.at(200)
    app.save()
    expect(await app.observe(1)).toBe('outdated')
    app.at(300)
    await app.observe()
    fs.unlinkSync(app.config)
    fs.unlinkSync(app.auth)
    app.at(400)
    expect(await app.observe(250)).toBe('outdated')
  })

  it('distinguishes an unchanged empty auth file from a damaged or incomplete login', async () => {
    const app = fixture()
    app.save()
    fs.writeFileSync(app.auth, '{}')
    await app.observe()
    app.at(200)
    fs.writeFileSync(app.auth, '{}')
    expect(await app.create()(101)).toBe('current')
    fs.writeFileSync(app.auth, '{"auth_mode":"chatgpt","tokens":{}}')
    expect(await app.observe(101)).toBe('unknown')
    fs.writeFileSync(app.auth, '{}')
    expect(await app.observe(101)).toBe('current')
  })

  it('detects a changed key with the same preview and a change to the active address', async () => {
    const app = fixture()
    app.save()
    await app.observe()
    app.at(200)
    app.save(undefined, undefined, 'fixture-bravo-suffix')
    expect(await app.observe(90)).toBe('outdated')
    app.at(300)
    await app.observe()
    app.at(400)
    app.save(undefined, 'https://two.invalid/v1', 'fixture-bravo-suffix')
    expect(await app.observe(250)).toBe('outdated')
  })

  it('persists only one digest and observation times with random inputs', async () => {
    const app = fixture()
    await fc.assert(fc.asyncProperty(fc.uuid(), async marker => {
      app.save('model-' + marker, `https://${marker}.invalid/v1`, 'fixture-' + marker)
      expect(await app.observe('stopped')).toBe('current')
      const files = fs.readdirSync(app.userData)
      expect(files).toHaveLength(1)
      const saved = JSON.parse(fs.readFileSync(path.join(app.userData, files[0]), 'utf8'))
      expect(Object.keys(saved).sort()).toEqual(['effectiveFingerprint', 'lastSeen', 'newAt', 'oldAt'])
      expect(typeof saved.effectiveFingerprint === 'string' && /^[a-f0-9]{64}$/.test(saved.effectiveFingerprint)).toBe(true)
      expect([saved.lastSeen, saved.newAt, saved.oldAt].every(Number.isSafeInteger)).toBe(true)
    }), { numRuns: 5 })
  })

  it('ignores refreshed official tokens and unused credentials but detects a switch to API authentication', async () => {
    const app = fixture()
    const login = (revision: number) => fs.writeFileSync(app.auth, JSON.stringify({
      auth_mode: 'chatgpt', OPENAI_API_KEY: 'unused-' + revision,
      tokens: { account_id: 'same-account', id_token: 'mock-' + revision, access_token: 'mock-' + revision },
    }))
    await app.observe()
    app.at(200)
    login(1)
    expect(await app.observe(1)).toBe('outdated')
    app.at(250)
    expect(await app.observe(201)).toBe('current')
    app.at(300)
    login(2)
    expect(await app.observe(201)).toBe('current')
    app.at(350)
    fs.writeFileSync(app.auth, JSON.stringify({ OPENAI_API_KEY: 'unused-2' }))
    expect(await app.observe(201)).toBe('outdated')
  })

  it('does not block or move the baseline on an ambiguous provider or login', async () => {
    const app = fixture()
    app.save()
    await app.observe()
    app.at(200)
    fs.writeFileSync(app.config, 'model_provider = "unknown-provider"\n')
    expect(await app.observe(1)).toBe('unknown')
    app.save()
    fs.writeFileSync(app.auth, '{"auth_mode":"chatgpt","OPENAI_API_KEY":"fixture"}')
    expect(await app.observe(1)).toBe('unknown')
    app.at(300)
    app.save('model-b')
    expect(await app.observe(150)).toBe('unknown')
    expect(await app.observe(1)).toBe('outdated')
  })

  it('normalizes implicit defaults and ignores an unused key on the selected connection', async () => {
    const app = fixture()
    app.save()
    await app.observe()
    app.at(150)
    fs.appendFileSync(app.config, '\nrequires_openai_auth = false\n')
    expect(await app.observe(101)).toBe('current')
    app.at(200)
    fs.appendFileSync(app.config, 'env_key = "EXAMPLE_TOKEN"\n')
    expect(await app.observe(101)).toBe('outdated')
    app.at(250)
    fs.writeFileSync(app.auth, '{"OPENAI_API_KEY":"unused-fixture"}')
    expect(await app.observe(201)).toBe('current')
    app.at(300)
    fs.writeFileSync(app.config, 'model_provider = "openai"\n')
    expect(await app.observe(201)).toBe('outdated')
    app.at(325)
    expect(await app.observe(301)).toBe('current')
    app.at(350)
    fs.writeFileSync(app.config, 'openai_base_url = "https://other.invalid/v1"\n')
    expect(await app.observe(301)).toBe('outdated')
    expect(await app.observe(330)).toBe('unknown')
  })

  it('detects a change to the model selected for reviews', async () => {
    const app = fixture()
    const save = (model: string) => fs.writeFileSync(app.config, 'model = "model-a"\nreview_model = "' + model + '"\n')
    save('model-b')
    await app.observe()
    app.at(200)
    save('model-c')
    expect(await app.observe(1)).toBe('outdated')
  })

  it.each(['profile = "other"', 'cli_auth_credentials_store = "keyring"', 'model = 42', 'mixed = [1, "two"]'])(
    'leaves unfamiliar settings inconclusive (%s)', async text => {
      const app = fixture()
      app.save()
      await app.observe()
      app.at(200)
      fs.writeFileSync(app.config, text)
      expect(await app.observe(1)).toBe('unknown')
      app.at(300)
      app.save()
      expect(await app.observe(101)).toBe('current')
    })

  it('ignores unreadable configurations without moving the last reliable observation', async () => {
    const app = fixture()
    app.save()
    await app.observe()
    app.at(200)
    fs.writeFileSync(app.auth, '{')
    expect(await app.observe(1)).toBe('unknown')
    app.save()
    fs.writeFileSync(app.config, 'model = [')
    expect(await app.observe(1)).toBe('unknown')
    fs.writeFileSync(app.config, '#'.repeat(MAX_NATIVE_CONFIG_BYTES + 1))
    expect(await app.observe(1)).toBe('unknown')
    app.at(300)
    app.save('model-b')
    expect(await app.observe(150)).toBe('unknown')
    expect(await app.observe(1)).toBe('outdated')
  })

  it('treats stopped separately from missing, invalid or future launch dates and clock rollback', async () => {
    const app = fixture()
    app.save()
    await app.observe()
    app.at(200)
    app.save('model-b')
    for (const start of [null, NaN, 0, -1, 5.5, 201]) expect(await app.observe(start)).toBe('unknown')
    expect(await app.observe(1)).toBe('outdated')
    expect(await app.observe('stopped')).toBe('current')
    app.at(50)
    expect(await app.observe(1)).toBe('unknown')
    app.at(300)
    expect(await app.create()(1)).not.toBe('outdated')
  })

  it('records overlapping observations in invocation order across service instances', async () => {
    const app = fixture()
    app.save()
    const first = app.observe()
    app.at(200)
    app.save('model-b')
    const second = app.create()(1)
    app.at(300)
    const third = app.observe(201)
    await first
    expect(await second).toBe('outdated')
    expect(await third).toBe('current')
    expect(await app.create()(100)).toBe('unknown')
  })

  it('does not act on damaged or unsafe history or prevent later observations after a failure', async () => {
    const app = fixture()
    app.save()
    await app.observe()
    const file = path.join(app.userData, fs.readdirSync(app.userData)[0])
    fs.writeFileSync(file, '{')
    app.save('model-b')
    expect(await app.observe(1)).toBe('unknown')
    fs.writeFileSync(file, ' '.repeat(64 * 1024))
    expect(await app.observe(1)).toBe('unknown')
    fs.unlinkSync(file)
    fs.mkdirSync(file)
    expect(await app.observe(1)).toBe('unknown')
    expect(await app.observe('stopped')).toBe('current')
    fs.rmdirSync(file)
    expect(await app.observe(1)).toBe('unknown')
    app.at(200)
    expect(await app.observe(101)).toBe('current')
  })

  it('does not block when saving fails and retries from the last reliable observation', async () => {
    const app = fixture()
    app.save()
    await app.observe()
    app.at(200)
    app.save('model-b')
    const write = vi.spyOn(safeLocalData, 'writeAtomicSafeUtf8File').mockRejectedValueOnce(new Error('disk full'))
    try {
      expect(await app.observe(1)).toBe('unknown')
    } finally {
      write.mockRestore()
    }
    app.at(300)
    expect(await app.observe(201)).toBe('unknown')
    expect(await app.observe(1)).toBe('outdated')
  })
})
