import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accountRealms, type AccountRealmId } from '../../realm-account'
import * as recovery from '../../recovery-files'
import * as media from '../../recovery-media-root'
import type { VaultAsset } from '../../vault-assets'
import type { VaultContext } from '../../vault-context'
import { saveHistoryMedia } from './works-history-save'

const showSaveDialog = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ dialog: { showSaveDialog } }))

const temporary: string[] = []
const image: VaultAsset = {
  id: 'A'.repeat(43), kind: 'image', extension: 'png',
  bytes: Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'),
}
const video: VaultAsset = {
  id: 'B'.repeat(43), kind: 'video', extension: 'mp4', bytes: Buffer.from('000000186674797069736f6d00000000', 'hex'),
}

afterEach(() => {
  vi.restoreAllMocks()
  showSaveDialog.mockReset()
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture(realmId: AccountRealmId = 'xm-account') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-history-save-')))
  temporary.push(root)
  const volumes = vi.spyOn(media, 'localVolumes').mockResolvedValue({ mounts: [path.parse(root).root], blocked: [] })
  const { siteId, origin } = accountRealms[realmId]
  const suffix = realmId === 'xm-account' ? '' : 'realms/api-account'
  const context: VaultContext = {
    identity: { siteId, realmId, accountOrigin: origin, userId: '7', sessionRevision: 1 },
    userData: path.join(root, 'data'), legacyOutputRoot: path.join(root, 'output', suffix),
    legacyOutputRoots: [path.join(root, 'previous', suffix)], assertCurrent() {},
  }
  function choose(filePath: string) {
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath })
  }
  return { root, context, choose, volumes, target: path.join(root, '副本.png') }
}

describe('saving a historical work to a new file', () => {
  it.each([
    image, video, { ...image, extension: 'jpg', bytes: Buffer.from('ffd8ffe0ffd9', 'hex') },
    { ...image, extension: 'webp', bytes: Buffer.from('RIFF0000WEBP') },
  ])('uses the native dialog and publishes only the verified $extension bytes', async (asset) => {
    const { root, context, choose } = fixture()
    const name = '保留原图.' + asset.extension
    const parent = { isDestroyed: () => false } as BrowserWindow
    choose(path.join(root, name))
    expect(await saveHistoryMedia(context, asset, parent)).toBe(true)
    expect(showSaveDialog).toHaveBeenCalledWith(parent, expect.objectContaining({
      defaultPath: expect.stringMatching(new RegExp('^[^/\\\\]+\\.' + asset.extension + '$')),
      filters: [{ name: expect.any(String), extensions: [asset.extension] }],
    }))
    expect(showSaveDialog.mock.calls[0][1].defaultPath).not.toContain(asset.id)
    expect(fs.readdirSync(root)).toEqual([name])
    expect(fs.readFileSync(path.join(root, name))).toEqual(asset.bytes)
    expect(fs.lstatSync(path.join(root, name)).nlink).toBe(1)
  })

  it('does no disk work on cancel and rejects an expired lease before and after the dialog', async () => {
    const { context, root, target, volumes } = fixture()
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: target })
    expect(await saveHistoryMedia(context, image, null)).toBe(false)
    const expired = () => { throw new Error('expired') }
    await expect(saveHistoryMedia({ ...context, assertCurrent: expired }, image, null)).rejects.toThrow('expired')
    expect(showSaveDialog).toHaveBeenCalledTimes(1)
    showSaveDialog.mockImplementationOnce(async () => {
      context.assertCurrent = expired
      return { canceled: false, filePath: target }
    })
    await expect(saveHistoryMedia(context, image, null)).rejects.toThrow('expired')
    expect(volumes).not.toHaveBeenCalled()
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('rejects other kinds and mismatched formats before prompting', async () => {
    const { context } = fixture()
    for (const asset of [{ ...image, extension: 'exe' }, { ...video, extension: 'png' }, { ...image, bytes: Buffer.alloc(0) }]) {
      await expect(saveHistoryMedia(context, asset, null)).rejects.toThrow()
    }
    await expect(saveHistoryMedia(context, { ...image, kind: 'audio', extension: 'wav' }, null)).rejects.toThrow()
    expect(showSaveDialog).not.toHaveBeenCalled()
  })

  it('refuses malformed or mismatched paths and does not pick a fallback location', async () => {
    const { context, root, choose } = fixture()
    for (const target of ['copy.png', path.join(root, 'copy.jpg'), path.join(root, 'x:stream.png'),
      path.join(root, 'missing', 'copy.png'), root + path.sep + '..' + path.sep + 'copy.png',
      path.join(root, 'xingmang-' + image.id + '.png')]) {
      choose(target)
      await expect(saveHistoryMedia(context, image, null)).rejects.toThrow()
    }
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('refuses an unverified volume or nested mount before creating any files', async () => {
    const { root, context, target, choose, volumes } = fixture()
    volumes.mockResolvedValueOnce({ mounts: [], blocked: [] })
    volumes.mockResolvedValueOnce({ mounts: [path.parse(root).root], blocked: [root] })
    for (let i = 0; i < 2; i++) {
      choose(target)
      await expect(saveHistoryMedia(context, image, null)).rejects.toThrow()
    }
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('protects application data and the shared legacy roots across both realms, including project media', async () => {
    const { root, context, choose } = fixture('api-account')
    for (const dir of [context.userData, context.legacyOutputRoot, path.join(root, 'output', 'user-8'),
      path.join(root, 'previous'), path.join(root, '星芒画布', '项目'), path.join(root, '自选项目', 'assets', 'user-7', '2026-12-03')]) {
      fs.mkdirSync(dir, { recursive: true })
      choose(path.join(dir, 'copy.png'))
      await expect(saveHistoryMedia(context, image, null)).rejects.toThrow()
      expect(fs.readdirSync(dir)).toEqual([])
    }
  })

  it('leaves an existing destination byte-for-byte intact for arbitrary previous content', async () => {
    const { context, root, target, choose } = fixture()
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 1024 }), async (bytes) => {
      fs.writeFileSync(target, bytes)
      choose(target)
      await expect(saveHistoryMedia(context, image, null)).rejects.toThrow()
      expect(fs.readFileSync(target)).toEqual(Buffer.from(bytes))
    }), { numRuns: 12 })
    expect(fs.readdirSync(root)).toEqual([path.basename(target)])
  })

  it('cannot replace a competing file created at the instant of publication', async () => {
    const { context, root, target, choose } = fixture()
    choose(target)
    const link = fs.linkSync
    vi.spyOn(fs, 'linkSync').mockImplementationOnce((from, to) => {
      fs.writeFileSync(target, '保留', { flag: 'wx' })
      link(from, to)
    })
    await expect(saveHistoryMedia(context, image, null)).rejects.toThrow()
    expect(fs.readFileSync(target, 'utf8')).toBe('保留')
    expect(fs.readdirSync(root)).toEqual([path.basename(target)])
  })

  it('rejects a directory junction even when it leads to another writable directory', async () => {
    const { context, root, choose } = fixture()
    const alias = path.join(root, 'alias')
    const real = path.join(root, 'real')
    fs.mkdirSync(real)
    fs.symlinkSync(real, alias, 'junction')
    choose(path.join(alias, 'copy.png'))
    await expect(saveHistoryMedia(context, image, null)).rejects.toThrow()
    expect(fs.readdirSync(real)).toEqual([])
  })

  it('aborts a switch at the last lease check and removes the verified temporary file', async () => {
    const { context, root, target, choose } = fixture()
    choose(target)
    const publish = recovery.publishRecoveryFile
    vi.spyOn(recovery, 'publishRecoveryFile').mockImplementationOnce(async (part, final, guard) => {
      context.assertCurrent = () => { throw new Error('expired') }
      return publish(part, final, guard)
    })
    await expect(saveHistoryMedia(context, image, null)).rejects.toThrow('expired')
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('stops a large write on a switch and removes its unpublished prefix', async () => {
    const { context, root, choose } = fixture()
    choose(path.join(root, 'movie.mp4'))
    const bytes = Buffer.concat([video.bytes, Buffer.alloc(2 * 1024 * 1024)])
    context.assertCurrent = () => {
      const part = fs.readdirSync(root).find(name => name.endsWith('.part'))
      if (!part) return
      const size = fs.lstatSync(path.join(root, part)).size
      if (size > 0 && size < bytes.length) throw new Error('expired')
    }
    await expect(saveHistoryMedia(context, { ...video, bytes }, null)).rejects.toThrow('expired')
    expect(fs.readdirSync(root)).toEqual([])
  })

  it.each(['replaced', 'modified'])('does not delete or publish a %s temporary file', async (change) => {
    const { context, root, target, choose } = fixture()
    choose(target)
    const publish = recovery.publishRecoveryFile
    let foreign = ''
    vi.spyOn(recovery, 'publishRecoveryFile').mockImplementationOnce(async (part, final, guard) => {
      if (change === 'replaced') fs.renameSync(part, path.join(root, 'displaced'))
      fs.writeFileSync(part, '另一份文件')
      foreign = part
      return publish(part, final, guard)
    })
    await expect(saveHistoryMedia(context, image, null)).rejects.toThrow()
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readFileSync(foreign, 'utf8')).toBe('另一份文件')
  })
})
