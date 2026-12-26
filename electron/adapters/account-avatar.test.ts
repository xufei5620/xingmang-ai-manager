import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { avatarStorageKey } from '../../src/renderer-v2/local-avatar'
import { savedAccountId } from '../saved-accounts'
import type { UiAvatar } from '../ui-bridge/core/avatar-contract'
import { avatarImageSize, createAvatarRecompressor, createAvatarStore, parseAvatar, parseLegacyAvatar, readAvatarPng, type AvatarOwner, type AvatarStore } from './account-avatar'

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
const picture = (bytes: Buffer): UiAvatar => ({ kind: 'image', imageUrl: url(bytes) })
const rebuilt = picture(png(99))
const legacyEntry = (owner: AvatarOwner, bytes: Buffer) => ({
  name: avatarStorageKey(owner),
  value: JSON.stringify({ version: 1, dataUrl: url(bytes), updatedAt: '2026-10-01T00:00:00.000Z' }),
})

describe('account avatar', () => {
  let root: string
  let directory: string
  const recompress = vi.fn((_png: Buffer): Buffer | null => png(99))

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-avatar-')))
    directory = path.join(root, 'avatars')
    recompress.mockReset().mockImplementation(() => png(99))
  })
  afterEach(() => fs.rm(root, { recursive: true, force: true }))

  function create(): AvatarStore {
    return createAvatarStore({ directory, allowedOrigins: [origin], recompress })
  }

  function read(owner: AvatarOwner): Promise<UiAvatar> {
    return create().read(savedAccountId(owner.origin, owner.userId))
  }

  function fileOf(owner: AvatarOwner): string {
    return path.join(directory, `${savedAccountId(owner.origin, owner.userId)}.json`)
  }

  it('starts with the initial and keeps every kind of choice across restarts, per account', async () => {
    await expect(read(lin)).resolves.toEqual({ kind: 'initial' })
    for (const choice of [{ kind: 'initial' }, { kind: 'preset', id: 'owl' }] satisfies UiAvatar[]) {
      await expect(create().write(lin, choice)).resolves.toEqual(choice)
      await expect(read(lin)).resolves.toEqual(choice)
    }
    await expect(read(chen)).resolves.toEqual({ kind: 'initial' })
  })

  it('stores the re-encoded picture, never the bytes it was given', async () => {
    await expect(create().write(lin, picture(png(1, 256, 256, 'GPS 31.2,121.4')))).resolves.toEqual(rebuilt)
    await expect(read(lin)).resolves.toEqual(rebuilt)
    expect(recompress).toHaveBeenCalledOnce()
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
  ])('recognizes invalid avatar %# before decoding anything', (input) => {
    expect(parseAvatar(input)).toBeNull()
  })

  it('keeps the previous avatar when the picture cannot be decoded', async () => {
    await create().write(lin, { kind: 'preset', id: 'pink' })
    recompress.mockReturnValueOnce(null)
    await expect(create().write(lin, picture(png(1)))).rejects.toMatchObject({ code: 'IMAGE_DAMAGED', message: '图片已损坏，请更换图片' })
    recompress.mockImplementationOnce(() => { throw new Error('native decoder failed') })
    await expect(create().write(lin, picture(png(1)))).rejects.toMatchObject({ code: 'IMAGE_DAMAGED' })
    await expect(read(lin)).resolves.toEqual({ kind: 'preset', id: 'pink' })
  })

  it('says so when the saved avatar cannot be read, and lets the customer set it again', async () => {
    await fs.mkdir(directory)
    for (const damaged of ['{', '{"version":2,"avatar":{"kind":"initial"}}', '{"version":1,"avatar":{"kind":"image","imageUrl":"file:///x"}}']) {
      await fs.writeFile(fileOf(lin), damaged)
      await expect(read(lin)).rejects.toMatchObject({ code: 'UNREADABLE' })
    }
    await create().write(lin, { kind: 'preset', id: 'mail' })
    await expect(read(lin)).resolves.toEqual({ kind: 'preset', id: 'mail' })
  })

  it('refuses an account number that is not one', async () => {
    await fs.writeFile(path.join(root, 'secret.json'), '{"version":1,"avatar":{"kind":"initial"}}')
    for (const id of ['../secret', '', 'A'.repeat(64), `${'a'.repeat(64)}\n`]) await expect(create().read(id), id).rejects.toMatchObject({ code: 'UNREADABLE' })
  })

  it.runIf(process.platform !== 'win32')('does not write through a linked directory or file', async () => {
    const outside = path.join(root, 'outside')
    await fs.mkdir(outside)
    await fs.symlink(outside, directory)
    await expect(create().write(lin, { kind: 'preset', id: 'owl' })).rejects.toMatchObject({ code: 'SAVE_FAILED', message: '头像保存失败，请重试' })
    await expect(fs.readdir(outside)).resolves.toEqual([])
    await fs.rm(directory)
    await fs.mkdir(directory)
    const target = path.join(outside, 'target.json')
    await fs.writeFile(target, 'keep')
    await fs.symlink(target, fileOf(lin))
    await create().write(lin, { kind: 'preset', id: 'owl' }).catch(() => undefined)
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('keep')
  })

  describe('avatars from the previous interface', () => {
    it('brings each one to its own account and is harmless to repeat', async () => {
      const entries = [legacyEntry(lin, png(1)), legacyEntry(chen, png(2))]
      await expect(create().importLegacy(entries)).resolves.toEqual({ imported: 2, skipped: 0 })
      await expect(read(lin)).resolves.toEqual(rebuilt)
      await expect(create().importLegacy(entries)).resolves.toEqual({ imported: 0, skipped: 2 })
    })

    it('never overrides a choice made in this version, including going back to the initial', async () => {
      await create().write(lin, { kind: 'initial' })
      await expect(create().importLegacy([legacyEntry(lin, png(1))])).resolves.toEqual({ imported: 0, skipped: 1 })
      await expect(read(lin)).resolves.toEqual({ kind: 'initial' })
    })

    it('skips damaged entries and other sites without losing the good ones', async () => {
      const good = legacyEntry(lin, png(1))
      const entries = [
        { name: good.name, value: '{' },
        { name: 'xingmang-v2-theme', value: good.value },
        { name: `xingmang-v2-avatar:${encodeURIComponent('https://example.com')}:7`, value: good.value },
        { name: 'xingmang-v2-avatar:%E0%A4%A:7', value: good.value },
        good,
      ]
      await expect(create().importLegacy(entries)).resolves.toEqual({ imported: 1, skipped: 4 })
      await expect(fs.readdir(directory)).resolves.toEqual([path.basename(fileOf(lin))])
      expect(parseLegacyAvatar(good.name, good.value, [])).toBeNull()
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
