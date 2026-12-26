import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { avatarStorageKey } from '../../src/renderer-v2/local-avatar'
import type { UiAvatarAdapter } from '../../xingmang/core/avatar-contract'
import { savedAccountId } from '../saved-accounts'
import { avatarImageSize, createAvatarAdapter, createAvatarRecompressor, parseLegacyAvatar, readAvatarPng, type AvatarAdapter, type AvatarOwner, type AvatarView } from './account-avatar'

const origin = 'https://xm.solov.cc'
const lin: AvatarOwner = { origin, userId: 7 }
const chen: AvatarOwner = { origin, userId: 8 }

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)])
}

function png(fill: number, width = avatarImageSize, height = avatarImageSize, extra = ''): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 0, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    ...(extra ? [chunk('tEXt', Buffer.from(extra))] : []),
    chunk('IDAT', deflateSync(Buffer.alloc(64, fill))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const url = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`
const picture = (bytes: Buffer): AvatarView => ({ kind: 'image', imageUrl: url(bytes) })
const rebuilt = picture(png(99))
const legacyEntry = (owner: AvatarOwner, bytes: Buffer) => ({
  key: avatarStorageKey(owner),
  value: JSON.stringify({ version: 1, dataUrl: url(bytes), updatedAt: '2026-10-01T00:00:00.000Z' }),
})

describe('account avatar', () => {
  let root: string
  let directory: string
  let owner: AvatarOwner | null
  const recompress = vi.fn((_png: Buffer): Buffer | null => png(99))

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-avatar-')))
    directory = path.join(root, 'avatars')
    owner = lin
    recompress.mockReset().mockImplementation(() => png(99))
  })
  afterEach(() => fs.rm(root, { recursive: true, force: true }))

  function create(): AvatarAdapter {
    return createAvatarAdapter({ directory, allowedOrigins: [origin], currentOwner: () => owner, listSavedOwners: async () => [lin, chen], recompress })
  }

  function fileOf(who: AvatarOwner): string {
    return path.join(directory, `${savedAccountId(who.origin, who.userId)}.json`)
  }

  it('matches the renderer contract', () => {
    const contract: UiAvatarAdapter = create()
    const local: AvatarAdapter = contract
    expect(Object.keys(local).sort()).toEqual(['getAvatar', 'importLegacyAvatars', 'listSavedAvatars', 'setAvatar'])
  })

  it('starts with the initial and keeps every kind of choice across restarts', async () => {
    await expect(create().getAvatar()).resolves.toEqual({ ok: true, data: { kind: 'initial' } })
    for (const choice of [{ kind: 'preset', id: 'owl' }, { kind: 'initial' }] satisfies AvatarView[]) {
      await expect(create().setAvatar(choice)).resolves.toEqual({ ok: true, data: choice })
      await expect(create().getAvatar()).resolves.toEqual({ ok: true, data: choice })
    }
  })

  it('stores the re-encoded picture, never the bytes it was given', async () => {
    await expect(create().setAvatar(picture(png(1, 256, 256, 'GPS 31.2,121.4')))).resolves.toEqual({ ok: true, data: rebuilt })
    await expect(create().getAvatar()).resolves.toEqual({ ok: true, data: rebuilt })
    expect(recompress).toHaveBeenCalledOnce()
  })

  it('keeps accounts apart and lists the saved ones', async () => {
    await create().setAvatar({ kind: 'preset', id: 'owl' })
    owner = chen
    await expect(create().getAvatar()).resolves.toEqual({ ok: true, data: { kind: 'initial' } })
    await expect(create().listSavedAvatars()).resolves.toEqual({
      ok: true,
      data: [
        { savedAccountId: savedAccountId(origin, 7), avatar: { kind: 'preset', id: 'owl' } },
        { savedAccountId: savedAccountId(origin, 8), avatar: { kind: 'initial' } },
      ],
    })
  })

  it('saves under the account that asked even if another one signs in meanwhile', async () => {
    const adapter = create()
    const saving = adapter.setAvatar({ kind: 'preset', id: 'crane' })
    owner = chen
    await saving
    await expect(adapter.getAvatar()).resolves.toEqual({ ok: true, data: { kind: 'initial' } })
    owner = lin
    await expect(adapter.getAvatar()).resolves.toEqual({ ok: true, data: { kind: 'preset', id: 'crane' } })
  })

  it('needs a signed-in account', async () => {
    owner = null
    await expect(create().getAvatar()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    await expect(create().setAvatar({ kind: 'initial' })).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it.each([
    null,
    'owl',
    { kind: 'preset', id: '../../x' },
    { kind: 'preset', id: 'toString' },
    { kind: 'initial', path: '/etc/passwd' },
    { kind: 'image', imageUrl: 'https://example.com/a.png' },
    { kind: 'image', imageUrl: 'data:image/svg+xml;base64,PHN2Zy8+' },
    { kind: 'image', imageUrl: url(png(1, 60000, 60000)) },
    { kind: 'image', imageUrl: `${url(png(1))}"onerror=` },
    { kind: 'image', imageUrl: `data:image/png;base64,${'A'.repeat(600 * 1024)}` },
  ])('refuses invalid input %# before decoding anything', async (input) => {
    await expect(create().setAvatar(input as AvatarView)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(recompress).not.toHaveBeenCalled()
    await expect(fs.readdir(root)).resolves.toEqual([])
  })

  it('keeps the previous avatar when the picture cannot be decoded', async () => {
    await create().setAvatar({ kind: 'preset', id: 'pink' })
    recompress.mockReturnValueOnce(null)
    await expect(create().setAvatar(picture(png(1)))).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', customerMessage: '图片已损坏，请更换图片' } })
    recompress.mockImplementationOnce(() => { throw new Error('native decoder failed') })
    await expect(create().setAvatar(picture(png(1)))).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await expect(create().getAvatar()).resolves.toEqual({ ok: true, data: { kind: 'preset', id: 'pink' } })
  })

  it('says so when the saved avatar cannot be read, and lets the customer set it again', async () => {
    await fs.mkdir(directory)
    for (const damaged of ['{', '{"version":2,"avatar":{"kind":"initial"}}', '{"version":1,"avatar":{"kind":"image","imageUrl":"file:///x"}}']) {
      await fs.writeFile(fileOf(lin), damaged)
      await expect(create().getAvatar()).resolves.toMatchObject({ ok: false, error: { code: 'UNREADABLE' } })
      await expect(create().listSavedAvatars()).resolves.toMatchObject({ ok: true, data: [{ avatar: { kind: 'initial' } }, { avatar: { kind: 'initial' } }] })
    }
    await expect(create().setAvatar({ kind: 'preset', id: 'mail' })).resolves.toMatchObject({ ok: true })
    await expect(create().getAvatar()).resolves.toEqual({ ok: true, data: { kind: 'preset', id: 'mail' } })
  })

  it.runIf(process.platform !== 'win32')('does not write through a linked directory or file', async () => {
    const outside = path.join(root, 'outside')
    await fs.mkdir(outside)
    await fs.symlink(outside, directory)
    await expect(create().setAvatar({ kind: 'preset', id: 'owl' })).resolves.toMatchObject({ ok: false, error: { code: 'SAVE_FAILED', customerMessage: '头像保存失败，请重试' } })
    await expect(fs.readdir(outside)).resolves.toEqual([])
    await fs.rm(directory)
    await fs.mkdir(directory)
    const target = path.join(outside, 'target.json')
    await fs.writeFile(target, 'keep')
    await fs.symlink(target, fileOf(lin))
    await create().setAvatar({ kind: 'preset', id: 'owl' })
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('keep')
  })

  describe('avatars from the previous interface', () => {
    it('brings each one to its own account and is harmless to repeat', async () => {
      const entries = [legacyEntry(lin, png(1)), legacyEntry(chen, png(2))]
      await expect(create().importLegacyAvatars({ entries })).resolves.toEqual({ ok: true, data: { imported: 2, skipped: 0 } })
      await expect(create().getAvatar()).resolves.toEqual({ ok: true, data: rebuilt })
      await expect(create().importLegacyAvatars({ entries })).resolves.toEqual({ ok: true, data: { imported: 0, skipped: 2 } })
    })

    it('never overrides a choice made in this version, including going back to the initial', async () => {
      await create().setAvatar({ kind: 'initial' })
      await expect(create().importLegacyAvatars({ entries: [legacyEntry(lin, png(1))] })).resolves.toEqual({ ok: true, data: { imported: 0, skipped: 1 } })
      await expect(create().getAvatar()).resolves.toEqual({ ok: true, data: { kind: 'initial' } })
    })

    it('skips damaged entries and other sites without losing the good ones', async () => {
      const good = legacyEntry(lin, png(1))
      const entries = [
        { key: good.key, value: '{' },
        { key: 'xingmang-v2-theme', value: good.value },
        { key: `xingmang-v2-avatar:${encodeURIComponent('https://example.com')}:7`, value: good.value },
        { key: 'xingmang-v2-avatar:%E0%A4%A:7', value: good.value },
        null as unknown as typeof good,
        good,
      ]
      await expect(create().importLegacyAvatars({ entries })).resolves.toEqual({ ok: true, data: { imported: 1, skipped: 5 } })
      await expect(fs.readdir(directory)).resolves.toEqual([path.basename(fileOf(lin))])
      expect(parseLegacyAvatar(good.key, good.value, [])).toBeNull()
    })

    it('refuses an oversized batch', async () => {
      const entries = Array.from({ length: 65 }, () => legacyEntry(lin, png(1)))
      await expect(create().importLegacyAvatars({ entries })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    })
  })

  it('accepts only canonical pictures of the fixed size', () => {
    expect(readAvatarPng(url(png(1)))).toEqual(png(1))
    expect(readAvatarPng(url(png(1, 255, 256)))).toBeNull()
    expect(readAvatarPng(`${url(png(1))}\n`)).toBeNull()
  })

  it('drops what the native decoder cannot open or sizes differently', () => {
    const decoded = (isEmpty: boolean, width: number) => createAvatarRecompressor({
      createFromBuffer: () => ({ isEmpty: () => isEmpty, getSize: () => ({ width, height: 256 }), toPNG: () => png(5) }),
    })(png(1))
    expect(decoded(true, 0)).toBeNull()
    expect(decoded(false, 128)).toBeNull()
    expect(decoded(false, 256)).toEqual(png(5))
  })
})
