import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrcaAdapterLease } from './adapters/orca'
import { ConfigBackupStore } from './backups'
import { codexDeepSeekConfigSnapshotName, inspectProviderConfig } from './config-files'
import { ToolConfigOwnershipStore } from './tool-config-ownership'
import { providerConfigPaths } from './config-files-context'
import { createWorkbenchCliAccess, type WorkbenchCliAccessOptions } from './workbench-cli-access'
import { createWorkbenchRestoreStore } from './workbench-restore-store'

const directories: string[] = []
afterEach(() => {
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-cli-access-')))
  directories.push(root)
  const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'custom') }
  fs.mkdirSync(roots.userHome)
  const files = providerConfigPaths('codex', roots)
  const env: NodeJS.ProcessEnv = { CODEX_HOME: roots.codexHome }
  let lease: OrcaAdapterLease | null = { siteId: 'xm', userId: 901, sessionRevision: 1 }
  let queue = Promise.resolve()
  let inside = false
  const answer = vi.fn<WorkbenchCliAccessOptions['showMessageBox']>(async () => ({ response: 1 }))
  const resolve = vi.fn<WorkbenchCliAccessOptions['credential']>(async () => ({
    model: 'gpt-5', apiKey: 'sk-test-managed', endpointId: 'primary',
  }))
  const store = createWorkbenchRestoreStore(path.join(root, 'undo'))
  const backups = new ConfigBackupStore({ userDataDirectory: path.join(root, 'backups'), providerRoots: roots })
  const options: WorkbenchCliAccessOptions = {
    currentLease: () => lease, providerRoots: () => roots, env: () => env,
    credential: resolve, showMessageBox: answer, restorePoints: store, backups: () => backups,
    ownership: { read: () => 'unknown' },
    serializeConfigWrite(operation) {
      const result = queue.then(async () => {
        if (inside) throw new Error('write queue reentered')
        inside = true
        try { return await operation() } finally { inside = false }
      })
      queue = result.then(() => {}, () => {})
      return result
    },
  }
  const app = createWorkbenchCliAccess(options)
  const contents = () => files.map(file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
  function official() {
    fs.mkdirSync(roots.codexHome)
    fs.writeFileSync(files[0], '# personal\r\nmodel = "gpt-5"\r\n')
    fs.writeFileSync(files[1], '{"auth_mode":"chatgpt","tokens":{"access_token":"fake-test-session","refresh_token":"fake-refresh","id_token":"fake-id"}}\n')
    return contents()
  }
  return {
    root, roots, files, env, answer, resolve, store, backups, options, app, official, contents,
    lease: () => lease!, switchTo(next: OrcaAdapterLease | null) { lease = next },
  }
}

describe('explicit external CLI consent and undo', () => {
  it.each([
    ['codex', 'forced_login_method = "chatgpt"'],
    ['codex', 'cli_auth_credentials_store = "keyring"'],
    ['codex', 'model_provider = "unknown"'],
    ['claude', '{"env":{"ANTHROPIC_BASE_URL":"https://custom.invalid"}}'],
    ['grok', '[endpoints]\nxai_api_base_url = "https://custom.invalid"'],
  ] as const)('does not request a credential for an incompatible %s configuration (%s)', async (provider, contents) => {
    const f = fixture()
    const [file] = providerConfigPaths(provider, f.roots)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, contents)
    expect(await f.app.connect(provider)).toMatchObject({ status: 'blocked' })
    expect(f.resolve).not.toHaveBeenCalled()
    expect(fs.readFileSync(file, 'utf8')).toBe(contents)
  })

  it.each(['user', 'site'])('never takes over a live root after a %s change', async change => {
    const x = fixture()
    const original = x.official()
    const owner = x.lease()
    expect(await x.app.connect('codex')).toEqual({ status: 'connected' })
    const managed = x.contents()
    x.switchTo({ ...owner, ...(change === 'site' ? { siteId: 'api' as const } : { userId: 902 }), sessionRevision: 2 })
    expect(await x.app.connect('codex')).toMatchObject({ status: 'blocked' })
    expect(x.resolve).toHaveBeenCalledTimes(1)
    expect(x.contents()).toEqual(managed)
    x.switchTo({ ...owner, sessionRevision: 3 })
    expect(await x.app.restore('codex')).toEqual({ status: 'restored' })
    expect(x.contents()).toEqual(original)
  })

  async function withDeepSeek() {
    const x = fixture()
    const config = [
      'model_provider = "deepseek-2"', 'model = "deepseek-flash"', 'review_model = "deepseek-flash"',
      'approval_policy = "on-request"', 'sandbox_mode = "workspace-write"',
      '[model_providers.deepseek-2]', 'name = "DeepSeek"', 'base_url = "https://api.deepseek.com"',
      'wire_api = "responses"', 'requires_openai_auth = true', 'supports_websockets = false', '',
    ].join('\r\n')
    fs.mkdirSync(x.roots.codexHome)
    fs.writeFileSync(x.files[0], config)
    fs.writeFileSync(x.files[1], JSON.stringify({ OPENAI_API_KEY: 'sk-syntheticDeepSeekSecret123' }))
    const ownership = new ToolConfigOwnershipStore(path.join(x.root, 'ownership'))
    await ownership.write('codex', inspectProviderConfig('codex', x.roots), 'manual')
    x.options.ownership = ownership
    const snapshot = path.join(x.roots.codexHome, codexDeepSeekConfigSnapshotName)
    return { ...x, config, snapshot, ownership }
  }

  it.each([false, true])('restores the exact previous DeepSeek snapshot (existing: %s)', async present => {
    const x = await withDeepSeek()
    const previous = x.config.replaceAll('deepseek-flash', 'deepseek-v4-pro')
    if (present) fs.writeFileSync(x.snapshot, previous)
    const original = x.contents()
    expect(await x.app.connect('codex')).toEqual({ status: 'connected' })
    expect(fs.readFileSync(x.snapshot, 'utf8')).toBe(x.config)
    expect(await x.app.restore('codex')).toEqual({ status: 'restored' })
    expect(x.contents()).toEqual(original)
    if (present) expect(fs.readFileSync(x.snapshot, 'utf8')).toBe(previous)
    else expect(fs.existsSync(x.snapshot)).toBe(false)
  })

  it('stops the entire restore if the DeepSeek snapshot was edited externally', async () => {
    const x = await withDeepSeek()
    expect(await x.app.connect('codex')).toEqual({ status: 'connected' })
    const managed = x.contents()
    fs.writeFileSync(x.snapshot, '# external edit')
    expect(await x.app.restore('codex')).toMatchObject({ status: 'blocked' })
    expect(x.contents()).toEqual(managed)
    expect(fs.readFileSync(x.snapshot, 'utf8')).toBe('# external edit')
  })

  it('cannot reuse an earlier manual record after another tool replaces the DeepSeek key', async () => {
    const x = await withDeepSeek()
    const read = x.ownership.read.bind(x.ownership)
    const newer = JSON.stringify({ OPENAI_API_KEY: 'sk-syntheticReplacedSecret123' })
    vi.spyOn(x.ownership, 'read').mockImplementationOnce((...args) => {
      const status = read(...args)
      fs.writeFileSync(x.files[1], newer)
      return status
    })
    expect(await x.app.connect('codex')).toMatchObject({ status: 'blocked' })
    expect(x.resolve).not.toHaveBeenCalled()
    expect(x.contents()).toEqual([x.config, newer])
    expect(fs.existsSync(x.snapshot)).toBe(false)
  })

  it.each(['claude', 'grok'] as const)('round trips a personal %s configuration without changing login files', async provider => {
    const x = fixture()
    const [file] = providerConfigPaths(provider, x.roots)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const text = provider === 'claude' ? '{"env":{"KEEP":"yes"}}\r\n' : 'theme = "keep"\r\n'
    fs.writeFileSync(file, text)
    const login = path.join(path.dirname(file), provider === 'claude' ? '.credentials.json' : 'auth.json')
    fs.writeFileSync(login, '{"personal":"unchanged"}')
    const previous = fs.statSync(login, { bigint: true })
    x.resolve.mockResolvedValue({ model: provider === 'claude' ? 'claude-sonnet-4' : 'grok-4', apiKey: 'sk-test-managed', endpointId: 'direct' })
    expect(await x.app.connect(provider)).toEqual({ status: 'connected' })
    expect(fs.readFileSync(file, 'utf8')).toContain('sk-test-managed')
    expect(await x.app.restore(provider)).toEqual({ status: 'restored' })
    expect(fs.readFileSync(file, 'utf8')).toBe(text)
    expect(fs.readFileSync(login, 'utf8')).toBe('{"personal":"unchanged"}')
    expect(fs.statSync(login, { bigint: true }).mtimeNs).toBe(previous.mtimeNs)
  })

  it.each(['login', 'file'] as const)('does not commit a pre-save backup after a %s change during the copy', async change => {
    const f = fixture()
    const original = f.official()
    const newerLogin = JSON.stringify({ OPENAI_API_KEY: 'synthetic-other-user' })
    const backups = new ConfigBackupStore({
      userDataDirectory: path.join(f.root, 'before-connection'), providerRoots: f.roots,
      hooks: {
        beforeBackupFile(_target, i) {
          if (i !== 0) return
          if (change === 'login') f.switchTo(null)
          fs.writeFileSync(f.files[1], newerLogin)
        },
      },
    })
    const app = createWorkbenchCliAccess({ ...f.options, backups: () => backups })
    expect(await app.connect('codex')).toMatchObject({ status: 'blocked' })
    expect(f.contents()).toEqual([original[0], newerLogin])
    expect(fs.readdirSync(backups.rootDirectory())).toEqual([])
  })

  it('shows the actual path, explains retained files and makes cancel side-effect free', async () => {
    const x = fixture()
    x.answer.mockResolvedValueOnce({ response: 0 })
    expect(await x.app.connect('codex')).toEqual({ status: 'cancelled' })
    const question = x.answer.mock.calls[0][0]
    expect(question.detail).toContain(x.roots.codexHome)
    expect(question.detail).toContain('AGENTS.md')
    expect(question.detail).toContain('备份')
    expect(question.defaultId).toBe(0)
    expect(question.cancelId).toBe(0)
    expect(x.resolve).not.toHaveBeenCalled()
    expect(fs.readdirSync(x.root)).toEqual(['home'])
  })

  it.each(['edit', 'backup'] as const)('does not bless a late %s change as part of the undo snapshot', async change => {
    const x = fixture()
    const original = x.official()
    const edit = '# subsequent user edit\nmodel = "gpt-5"\n'
    const read = x.backups.preSaveFingerprint.bind(x.backups)
    let calls = 0
    vi.spyOn(x.backups, 'preSaveFingerprint').mockImplementation((...args) => {
      const version = read(...args)
      ++calls
      if (calls === 2 && change === 'edit') fs.writeFileSync(x.files[0], edit)
      return calls > 2 && change === 'backup' ? '0'.repeat(64) : version
    })
    expect(await x.app.connect('codex')).toMatchObject({ status: 'blocked' })
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(await x.app.restore('codex')).toMatchObject({ status: 'blocked' })
    expect(x.contents()).toEqual([change === 'edit' ? edit : original[0], original[1]])
  })

  it('backs up an existing subscription once, replaces only after consent and restores it after restart', async () => {
    const x = fixture()
    const original = x.official()
    const save = vi.spyOn(x.store, 'save')
    const results = await Promise.all([x.app.connect('codex'), x.app.connect('codex')])
    expect(results).toEqual([{ status: 'connected' }, { status: 'connected' }])
    expect(x.answer).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    expect(x.contents()[1]).toContain('sk-test-managed')
    const next = createWorkbenchCliAccess(x.options)
    expect(await next.connect('codex')).toMatchObject({ status: 'blocked' })
    expect(x.resolve).toHaveBeenCalledTimes(1)
    expect(await next.restore('codex')).toEqual({ status: 'restored' })
    expect(x.contents()).toEqual(original)
    expect(x.store.read(x.lease(), 'codex')).toBeNull()
    expect(JSON.stringify(x.answer.mock.calls)).not.toMatch(/sk-test-managed|fake-test-session/)
  })

  async function connectWithReusedTempName(x: ReturnType<typeof fixture>, folder: string) {
    let reused: string | undefined
    const rename = fs.renameSync
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to)
      if (!reused && path.dirname(String(from)) === path.join(x.root, folder) && String(from).endsWith('.tmp')) {
        reused = String(from)
        fs.writeFileSync(reused, 'unrelated', { flag: 'wx' })
      }
    })
    try {
      const result = await x.app.connect('codex')
      expect(reused).toBeTruthy()
      expect(fs.readFileSync(reused!, 'utf8')).toBe('unrelated')
      return result
    } finally {
      spy.mockRestore()
    }
  }

  it.each(['undo', 'custom'])('does not revisit a consumed %s temp name after committing', async folder => {
    const x = fixture()
    const original = x.official()
    expect(await connectWithReusedTempName(x, folder)).toEqual({ status: 'connected' })
    expect(await x.app.restore('codex')).toEqual({ status: 'restored' })
    expect(x.contents()).toEqual(original)
  })

  it('leaves a reused temp name alone when a failed undo save rolls back both live files', async () => {
    const x = fixture()
    const original = x.official()
    vi.spyOn(x.store, 'save').mockImplementationOnce(() => { throw new Error('disk full') })
    expect(await connectWithReusedTempName(x, 'custom')).toMatchObject({ status: 'blocked' })
    expect(x.store.save).toHaveBeenCalledOnce()
    expect(x.contents()).toEqual(original)
    expect(x.store.read(x.lease(), 'codex')).toBeNull()
  })

  it('for an empty root, removes only managed files and keeps user instructions and backups', async () => {
    const x = fixture()
    expect(await x.app.connect('codex')).toEqual({ status: 'connected' })
    const note = path.join(x.roots.codexHome, 'AGENTS.md')
    fs.writeFileSync(note, 'keep this')
    expect(await x.app.restore('codex')).toEqual({ status: 'restored' })
    expect(x.contents()).toEqual([null, null])
    expect(fs.readFileSync(note, 'utf8')).toBe('keep this')
    expect(x.backups.list().length).toBeGreaterThanOrEqual(2)
  })

  it.each(['login', 'edit', 'root', 'environment'] as const)('stops on a %s change while the prompt is open', async change => {
    const x = fixture()
    const original = x.official()
    const second = path.join(x.root, 'second')
    x.answer.mockImplementationOnce(async () => {
      if (change === 'login') x.switchTo({ ...x.lease(), sessionRevision: 3 })
      if (change === 'edit') fs.writeFileSync(x.files[0], 'model = "personal"')
      if (change === 'root') x.roots.codexHome = x.env.CODEX_HOME = second
      if (change === 'environment') x.env.CODEX_HOME = second
      return { response: 1 }
    })
    expect(await x.app.connect('codex')).toMatchObject({ status: 'blocked' })
    expect(x.contents()).toEqual(change === 'edit' ? ['model = "personal"', original[1]] : original)
    expect(x.resolve).not.toHaveBeenCalled()
    expect(fs.existsSync(second)).toBe(false)
  })

  it('refuses a stale credential response and never leaks the raw failure', async () => {
    const x = fixture()
    x.resolve.mockImplementationOnce(async () => {
      x.switchTo({ siteId: 'api', userId: 901, sessionRevision: 2 })
      return { apiKey: 'sk-test-stale', model: 'gpt-5', endpointId: 'primary' }
    })
    expect(await x.app.connect('codex')).toMatchObject({ status: 'blocked' })
    x.resolve.mockRejectedValueOnce(new Error('sk-test-private'))
    const result = await x.app.connect('codex')
    expect(result.status).toBe('blocked')
    expect(JSON.stringify(result)).not.toContain('sk-test-private')
    expect(x.contents()).toEqual([null, null])
  })

  it('never falls back to ~/.claude when the tool has a custom config directory', async () => {
    const x = fixture()
    x.env.CLAUDE_CONFIG_DIR = path.join(x.root, 'other')
    expect(await x.app.connect('claude')).toMatchObject({ status: 'blocked' })
    expect(x.answer).not.toHaveBeenCalled()
    expect(fs.readdirSync(x.roots.userHome)).toEqual([])
  })

  it('restores both live files if saving the undo point fails', async () => {
    const x = fixture()
    const original = x.official()
    vi.spyOn(x.store, 'save').mockImplementationOnce(() => { throw new Error('disk full') })
    expect(await x.app.connect('codex')).toMatchObject({ status: 'blocked' })
    expect(x.store.save).toHaveBeenCalled()
    expect(x.contents()).toEqual(original)
    expect(x.store.read(x.lease(), 'codex')).toBeNull()
  })

  it('can retry safely if retiring the restore point fails', async () => {
    const x = fixture()
    const original = x.official()
    expect(await x.app.connect('codex')).toEqual({ status: 'connected' })
    const managed = x.contents()
    vi.spyOn(x.store, 'remove').mockImplementationOnce(() => { throw new Error('read only') })
    expect(await x.app.restore('codex')).toMatchObject({ status: 'blocked' })
    expect(x.contents()).toEqual(managed)
    expect(await x.app.restore('codex')).toEqual({ status: 'restored' })
    expect(x.contents()).toEqual(original)
  })

  it('does not restore from another account or over a newer external edit', async () => {
    const x = fixture()
    const owner = x.lease()
    x.official()
    expect(await x.app.connect('codex')).toEqual({ status: 'connected' })
    x.switchTo({ ...owner, siteId: 'api' })
    expect(await x.app.restore('codex')).toMatchObject({ status: 'blocked' })
    x.switchTo({ ...owner, sessionRevision: 3 })
    fs.writeFileSync(x.files[1], 'a newer login')
    expect(await x.app.restore('codex')).toMatchObject({ status: 'blocked' })
    expect(x.contents()[1]).toBe('a newer login')
    expect(x.store.read(owner, 'codex')).toBeTruthy()
  })
})

describe.runIf(process.platform === 'win32')('same-user Windows CLI paths', () => {
  it.each([
    ['direct', 'CUSTOM'],
    ['junction', 'custom'],
    ['junction', 'CUSTOM'],
  ])('backs up and restores an existing CODEX_HOME via %s with spelling %s', async (route, spelling) => {
    const x = fixture()
    const original = x.official()
    const parent = path.join(x.root, 'external')
    fs.mkdirSync(parent)
    const actual = path.join(parent, 'custom')
    fs.renameSync(x.roots.codexHome, actual)
    const entry = route === 'direct' ? parent : path.join(x.roots.userHome, 'relocated')
    if (route === 'junction') fs.symlinkSync(parent, entry, 'junction')
    x.roots.codexHome = x.env.CODEX_HOME = path.join(entry, spelling)
    expect(fs.realpathSync.native(x.roots.codexHome)).toBe(actual)
    const backups = new ConfigBackupStore({ userDataDirectory: path.join(x.root, 'backups'), providerRoots: x.roots })
    const app = createWorkbenchCliAccess({ ...x.options, backups: () => backups })
    const relocation = await import('./relocated-folders')
    const previous = relocation.activeRelocatedFolderPolicy()
    try {
      relocation.configureRelocatedFolderAccess('same-user', { homeDirectory: x.roots.userHome })
      expect(await app.connect('codex')).toEqual({ status: 'connected' })
      expect(backups.list()).toMatchObject([{ reason: 'pre-save', existingFileCount: 2, valid: true }])
      expect(await app.restore('codex')).toEqual({ status: 'restored' })
      expect(x.files.map(file => fs.readFileSync(path.join(actual, path.basename(file)), 'utf8'))).toEqual(original)
    } finally {
      relocation.setRelocatedFolderPolicy(previous)
    }
  })
})
