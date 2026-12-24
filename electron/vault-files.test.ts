import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCanvasProjectPackage } from './canvas-project-package'
import { createCanvasProjectFileInbox } from './canvas-project-file-launch'
import { createVaultFiles, type VaultDialogs } from './vault-files'
import { configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'

const folders: string[] = []
function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-vault-files-')))
  folders.push(dir)
  const state = { site: 'solov' as 'solov' | 'solov-api', revision: 1, user: 7, busy: false }
  const account = {
    getSiteId: () => state.site,
    assertReady() { if (state.busy) throw new Error('busy') },
    client: {
      getSessionRevision: () => state.revision,
      getSessionState: () => ({ authenticated: !!state.user, account: state.user ? { userId: state.user } : null }),
    },
  }
  const dialogs = {
    confirm: vi.fn<VaultDialogs['confirm']>(async () => true),
    preview: vi.fn<VaultDialogs['preview']>(async () => {}),
    onError: vi.fn(),
  }
  const deps = createVaultFiles(account, dialogs, {
    userData: path.join(dir, 'history'),
    legacyOutputRoot: () => path.join(dir, 'old'),
  })
  const inbox = createCanvasProjectFileInbox(process.platform)
  inbox.connect(deps)
  const file = path.join(dir, '样例.xingcanvas')
  const content = buildCanvasProjectPackage(JSON.stringify({ schemaVersion: 2, name: '原件', nodes: [], edges: [] }), [])
  fs.writeFileSync(file, content)
  return { state, inbox, deps, dialogs, file, content, dir, account }
}

afterEach(() => {
  setRelocatedFolderPolicy(null)
  vi.restoreAllMocks()
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('read-only system file previews', () => {
  it.each(['solov', 'solov-api'] as const)('checks the home fallback and legacy installation directory for only the active account on %s', async site => {
    const { state, account, dialogs, dir } = setup()
    state.site = site
    const home = path.join(dir, 'home')
    const exe = path.join(dir, 'program', 'app.exe')
    const suffix = site === 'solov' ? '' : 'realms/api-account'
    const preferred = path.join(home, 'Documents', 'XingmangAI', suffix)
    const add = (root: string, id: string) => {
      const folder = path.join(root, 'user-7', '2026-12-01')
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, 'xingmang-' + id.repeat(43) + '.png'),
        Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'))
    }
    const fallback = path.join(home, 'XingmangAI')
    add(path.join(fallback, suffix), 'A')
    add(path.join(dir, 'program', 'output', suffix), 'B')
    add(path.join(fallback, suffix ? '' : 'realms/api-account'), 'C')
    const options = { userData: path.join(home, 'app'), legacyOutputRoot: () => preferred }
    const view = createVaultFiles(account, dialogs, { ...options, installation: { home, execPath: exe } }).openHistory()
    const items = (await view.inspect()).filter(e => e.kind === 'image')
    expect(items.filter(row => row.state === 'ready')).toHaveLength(2)
    expect((await createVaultFiles(account, dialogs, options).openHistory().inspect()).filter(e => e.kind === 'image')).toEqual([])
    expect(fs.existsSync(preferred)).toBe(false)
    expect(fs.existsSync(options.userData)).toBe(false)
  })

  it.runIf(process.platform === 'win32')('resolves relocated AppData and Documents only for the same user and rejects nested links and swaps', async () => {
    const { account, dialogs, dir, content } = setup()
    const home = path.join(dir, 'home')
    const moved = path.join(dir, 'moved')
    fs.mkdirSync(home)
    fs.mkdirSync(moved)
    configureRelocatedFolderAccess('same-user', { homeDirectory: home })
    for (const name of ['AppData', 'Documents']) {
      const physical = path.join(moved, name)
      fs.mkdirSync(physical)
      fs.symlinkSync(physical, path.join(home, name), 'junction')
    }
    const file = path.join(home, 'Documents', '项目.xingcanvas')
    fs.writeFileSync(file, content)
    const options = {
      userData: path.join(home, 'AppData', 'Roaming', 'Xingmang'),
      legacyOutputRoot: () => path.join(home, 'Documents', 'XingmangAI'),
    }
    const same = createVaultFiles(account, dialogs, { ...options, windowsExecutionMode: 'same-user' })
    const elevated = createVaultFiles(account, dialogs, { ...options, windowsExecutionMode: 'trusted-only' })
    const signal = new AbortController().signal
    await same.preview(file, same.capture()!, signal)
    expect(dialogs.preview).toHaveBeenCalledOnce()
    await expect(elevated.preview(file, elevated.capture()!, signal)).rejects.toThrow()
    const history = same.openHistory()
    expect(await history.inspect()).toEqual([])
    const nested = path.join(home, 'Documents', 'nested')
    fs.mkdirSync(path.join(moved, 'other'))
    fs.writeFileSync(path.join(moved, 'other', '项目.xingcanvas'), content)
    fs.symlinkSync(path.join(moved, 'other'), nested, 'junction')
    try {
      await expect(same.preview(path.join(nested, '项目.xingcanvas'), same.capture()!, signal)).rejects.toThrow()
    } finally { fs.unlinkSync(nested) }
    fs.unlinkSync(path.join(home, 'AppData'))
    fs.mkdirSync(path.join(home, 'AppData'))
    await expect(history.inspect()).rejects.toThrow()
    expect(dialogs.preview).toHaveBeenCalledOnce()
  })

  it('waits for consent before reading a queued file and skips rejected files', async () => {
    const { state, inbox, file, dialogs, dir, content } = setup()
    state.busy = true
    const open = vi.spyOn(fs.promises, 'open')
    expect(inbox.accept(file)).toBe(true)
    await inbox.drain()
    state.busy = false
    state.site = 'solov-api'
    dialogs.confirm.mockResolvedValueOnce(false)
    await inbox.drain()
    expect(open).not.toHaveBeenCalled()
    expect(dialogs.confirm.mock.calls[0][0]).toContain('历史账号')
    expect(dialogs.confirm.mock.calls[0][0]).toContain('7')
    const another = path.join(dir, '另一份.xingcanvas')
    fs.writeFileSync(another, content)
    state.user = 0
    inbox.accept(another)
    state.user = 7
    await inbox.drain()
    expect(dialogs.confirm).toHaveBeenCalledTimes(2)
    expect(dialogs.preview).toHaveBeenCalledTimes(1)
    expect(dialogs.preview.mock.calls[0][0]).toContain('原件')
    expect(dialogs.preview.mock.calls[0][0]).not.toContain(dir)
    expect(fs.readdirSync(dir)).toHaveLength(2)
    expect(fs.readFileSync(another, 'utf8')).toBe(content)
    inbox.dispose()
  })

  it('pins the source session and rejects account switches, reauthentication and cloned identities', async () => {
    const { deps, state, inbox, dialogs, file } = setup()
    const pinned = deps.capture()!
    expect(() => deps.assertCurrent({ ...pinned })).toThrow()
    state.site = 'solov-api'
    expect(() => deps.assertCurrent(pinned)).toThrow()
    state.site = 'solov'
    state.revision++
    expect(() => deps.assertCurrent(pinned)).toThrow()
    inbox.accept(file)
    await inbox.drain()
    expect(dialogs.confirm).not.toHaveBeenCalled()
    expect(dialogs.preview).toHaveBeenCalledTimes(1)
    inbox.dispose()
  })

  it('expires export and history access when the preview closes or the account changes', async () => {
    const { state, deps, dialogs, file, dir } = setup()
    const view = deps.openHistory()
    const assertActive = vi.fn()
    const target = {
      siteId: 'solov', userId: '7', customRoot: path.join(dir, 'new'), assertActive,
      async withLock(): Promise<never> { throw new Error('unexpected lock') },
    }
    const confirm = vi.fn(async () => true)
    await deps.preview(file, deps.capture()!, new AbortController().signal)
    await expect(dialogs.preview.mock.calls[0][2]!(target, confirm)).rejects.toThrow('预览已关闭')
    dialogs.preview.mockImplementationOnce(async (_detail, _signal, save) => {
      state.revision += 2
      await expect(save!(target, confirm)).rejects.toThrow()
    })
    await expect(deps.preview(file, deps.capture()!, new AbortController().signal)).rejects.toThrow()
    await expect(view.inspect()).rejects.toThrow()
    expect(assertActive).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('rejects damaged packages and invalid unreferenced assets without exposing arbitrary content', async () => {
    const { deps, dialogs, file, content } = setup()
    for (const bad of [
      'not json', JSON.stringify({ ...JSON.parse(content), assets: [{ assetId: 'a'.repeat(43) }] }),
    ]) {
      fs.writeFileSync(file, bad)
      await expect(deps.preview(file, deps.capture()!, new AbortController().signal)).rejects.toThrow()
    }
    expect(dialogs.preview).not.toHaveBeenCalled()
  })

  it('aborts the remaining reads and preview if the account changes after opening the file', async () => {
    const { deps, dialogs, file, state } = setup()
    const open = fs.promises.open.bind(fs.promises)
    const read = vi.fn()
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args)
      vi.spyOn(handle, 'read').mockImplementation(read)
      state.revision++
      return handle
    })
    await expect(deps.preview(file, deps.capture()!, new AbortController().signal)).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
    expect(dialogs.preview).not.toHaveBeenCalled()
    fs.renameSync(file, file + '.closed')
  })
})
