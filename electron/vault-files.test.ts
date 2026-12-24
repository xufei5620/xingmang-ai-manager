import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCanvasProjectPackage } from './canvas-project-package'
import { createCanvasProjectFileInbox } from './canvas-project-file-launch'
import { createVaultFiles, type VaultDialogs } from './vault-files'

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
  return { state, inbox, deps, dialogs, file, content, dir }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('系统文件只读预览', () => {
  it('恢复中不读取，明确确认后才按原站预览，拒绝的文件不读', async () => {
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

  it('已登录立即绑定，跨站同号、同号重登和身份副本均不接受', async () => {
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

  it('文件导出与历史浏览都绑定原始会话，预览关闭或切号不再保留授权', async () => {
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

  it('损坏包和未引用的假资产也拒绝，不展示任意文件内容', async () => {
    const { deps, dialogs, file, content } = setup()
    for (const bad of [
      'not json', JSON.stringify({ ...JSON.parse(content), assets: [{ assetId: 'a'.repeat(43) }] }),
    ]) {
      fs.writeFileSync(file, bad)
      await expect(deps.preview(file, deps.capture()!, new AbortController().signal)).rejects.toThrow()
    }
    expect(dialogs.preview).not.toHaveBeenCalled()
  })

  it('切号发生在打开文件之后，中止旧文件其余读取和展示', async () => {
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
