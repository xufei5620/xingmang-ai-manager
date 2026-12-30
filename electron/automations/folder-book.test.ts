import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RealmAccountOwner } from '../realm-account'
import { createFolderBook } from './folder-book'

const alice: RealmAccountOwner = { realmId: 'xm-account', userId: '1' }
const bob: RealmAccountOwner = { realmId: 'xm-account', userId: '2' }
const directories: string[] = []

function createBook() {
  const userDataPath = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-folder-book-')))
  directories.push(userDataPath)
  const storage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret' as const,
    encryptString: (text: string) => Buffer.from(`encrypted:${Buffer.from(text).toString('hex')}`),
    decryptString: (data: Buffer) => Buffer.from(data.toString().slice('encrypted:'.length), 'hex').toString(),
  }
  return { userDataPath, storage, book: createFolderBook({ userDataPath, storage }), reopen: () => createFolderBook({ userDataPath, storage }) }
}

afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

describe('automation folder book', () => {
  it('gives the same folder the same number, also after a restart, and never shows its path', async () => {
    const { userDataPath, book, reopen } = createBook()
    const shop = path.join(userDataPath, '店里')
    const [first, second] = await Promise.all([book.add(alice, shop), book.add(alice, `${shop}${path.sep}`)])
    expect(second).toEqual(first)
    expect(first).toEqual({ folderId: expect.any(String), displayName: '店里' })
    expect(await reopen().pathOf(alice, first.folderId)).toBe(shop)
    expect(await reopen().resolve(alice, first.folderId)).toEqual(first)
  })

  it('keeps the folders of one account away from the next', async () => {
    const { userDataPath, book } = createBook()
    const { folderId } = await book.add(alice, path.join(userDataPath, '店里'))
    expect(await book.resolve(bob, folderId)).toBeNull()
    expect(await book.pathOf(bob, folderId)).toBeNull()
  })

  it('takes a new choice when the list is damaged for good, and keeps the damaged one', async () => {
    const { userDataPath, book, reopen } = createBook()
    const shop = path.join(userDataPath, '店里')
    const { folderId } = await book.add(alice, shop)
    const file = path.join(userDataPath, 'automations', 'v1', 'xm-account', 'user-1', 'folders.dat')
    fs.writeFileSync(file, 'broken')
    const later = reopen()
    expect(await later.pathOf(alice, folderId)).toBeNull()
    expect(fs.readFileSync(file, 'utf8')).toBe('broken')
    const again = await later.add(alice, shop)
    expect(fs.readFileSync(`${file}.damaged`, 'utf8')).toBe('broken')
    expect(await reopen().pathOf(alice, again.folderId)).toBe(shop)
  })

  it('does not start a new list while the old one is only out of reach', async () => {
    const { userDataPath, book, reopen } = createBook()
    const shop = path.join(userDataPath, '店里')
    const { folderId } = await book.add(alice, shop)
    const file = path.join(userDataPath, 'automations', 'v1', 'xm-account', 'user-1', 'folders.dat')
    fs.linkSync(file, `${file}.second`)
    const later = reopen()
    await expect(later.add(alice, path.join(userDataPath, '家里'))).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    await fs.promises.rm(`${file}.second`)
    expect(await later.pathOf(alice, folderId)).toBe(shop)
    expect(fs.existsSync(`${file}.damaged`)).toBe(false)
  })

  it('lists only the readable IDs, preserves every damaged list and does not grant the old IDs a new path', async () => {
    const { userDataPath, book, reopen } = createBook()
    const shop = path.join(userDataPath, '店里')
    const { folderId } = await book.add(alice, shop)
    const next = await book.add(alice, path.join(userDataPath, '家里'))
    const file = path.join(userDataPath, 'automations', 'v1', 'xm-account', 'user-1', 'folders.dat')
    expect(await book.readFolderIds(alice)).toEqual(new Set([folderId, next.folderId]))
    expect(await book.readFolderIds(bob)).toEqual(new Set())
    fs.writeFileSync(file, 'broken')
    expect(await book.readFolderIds(alice)).toEqual(new Set([folderId]))
    fs.writeFileSync(`${file}.previous`, 'previous broken')
    fs.writeFileSync(`${file}.damaged`, 'earlier broken')
    const later = reopen()
    expect(await later.readFolderIds(alice)).toEqual(new Set())
    expect(await later.pathOf(alice, folderId)).toBeNull()
    expect(fs.readFileSync(file, 'utf8')).toBe('broken')
    expect(fs.readFileSync(`${file}.previous`, 'utf8')).toBe('previous broken')
    expect(fs.readFileSync(`${file}.damaged`, 'utf8')).toBe('earlier broken')
    const again = await later.add(alice, shop)
    expect(again.folderId).not.toBe(folderId)
    expect(await reopen().readFolderIds(alice)).toEqual(new Set([again.folderId]))
    expect(await reopen().pathOf(alice, folderId)).toBeNull()
    expect(await reopen().resolve(alice, next.folderId)).toBeNull()
    expect(await reopen().pathOf(alice, again.folderId)).toBe(shop)
    const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.damaged'))
    expect(backups.map((name) => fs.readFileSync(path.join(path.dirname(file), name), 'utf8')))
      .toEqual(expect.arrayContaining(['broken', 'previous broken', 'earlier broken']))
  })

  it('distinguishes a temporarily locked or newer list from one that needs a new choice', async () => {
    const { userDataPath, book, storage } = createBook()
    await book.add(alice, path.join(userDataPath, '店里'))
    const file = path.join(userDataPath, 'automations', 'v1', 'xm-account', 'user-1', 'folders.dat')
    fs.linkSync(file, `${file}.second`)
    await expect(book.readFolderIds(alice)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    fs.rmSync(`${file}.second`)
    const newer = storage.encryptString(JSON.stringify({ version: 2 })).toString('base64')
    fs.writeFileSync(file, newer)
    await expect(book.readFolderIds(alice)).rejects.toMatchObject({ code: 'STORAGE_NEWER' })
    expect(fs.readFileSync(file, 'utf8')).toBe(newer)
  })

  it('asks for an update instead of another choice when the list was written by a newer version', async () => {
    const { userDataPath, book, reopen, storage } = createBook()
    await book.add(alice, path.join(userDataPath, '店里'))
    const file = path.join(userDataPath, 'automations', 'v1', 'xm-account', 'user-1', 'folders.dat')
    const newer = storage.encryptString(JSON.stringify({ version: 2, ...alice, folders: {} })).toString('base64')
    fs.writeFileSync(file, newer)
    await expect(reopen().add(alice, path.join(userDataPath, '家里'))).rejects.toMatchObject({ code: 'STORAGE_NEWER', message: expect.stringContaining('请更新') })
    expect(fs.readFileSync(file, 'utf8')).toBe(newer)
    expect(fs.readdirSync(path.dirname(file))).toEqual(['folders.dat'])
  })

  it('refuses a whole drive', async () => {
    const { book } = createBook()
    await expect(book.add(alice, path.parse(process.cwd()).root)).rejects.toThrow('不能选择整个磁盘')
  })
})
