import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as bounded from './bounded-file'
import { cutPower, fixture, removeMediaFolders, rows, tree } from './media-root-move.test-support'

afterEach(removeMediaFolders)

function asides(account: string) {
  return fs.readdirSync(path.dirname(account)).filter((name) => name.endsWith('.previous'))
    .map((name) => path.join(path.dirname(account), name))
}

describe('older copies in the media folders', () => {
  it('returns the bytes and count of copies it could not check or remove and allows a retry', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.move(f.a)
    const account = f.account(f.a)
    const [aside] = asides(account)
    const [locked, unreadable] = rows(account).map((row) => path.join(aside, row.relativePath as string))
    const left = fs.statSync(locked).size + fs.statSync(unreadable).size
    const total = await f.manager.mediaRoots.measureOlderCopies(7)
    expect(total).toBeGreaterThan(left)
    const unlink = fs.promises.unlink
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === locked) throw new Error('busy')
      return unlink(file)
    })
    const digest = bounded.readBoundedFileDigest
    vi.spyOn(bounded, 'readBoundedFileDigest').mockImplementation(async (file, ...args) => {
      if (file === unreadable) throw new Error('cannot read')
      return digest(file, ...args)
    })
    const inUse = tree(account)
    const remaining = { count: 2, bytes: left }
    expect(await f.manager.mediaRoots.removeOlderCopies(7)).toEqual({ freedBytes: total - left, remaining })
    expect(await f.manager.mediaRoots.removeOlderCopies(7)).toEqual({ freedBytes: 0, remaining })
    expect(await f.manager.mediaRoots.measureOlderCopies(7)).toBe(left)
    vi.restoreAllMocks()
    expect(await f.manager.mediaRoots.removeOlderCopies(7)).toEqual({ freedBytes: left })
    expect(await f.manager.mediaRoots.measureOlderCopies(7)).toBe(0)
    expect(tree(account)).toEqual(inUse)
  })

  it('keeps the space bounded however often the folder is changed back, and touches nothing in use', async () => {
    const f = fixture()
    await f.deliver()
    expect(await f.manager.mediaRoots.measureOlderCopies(7)).toBe(0)
    for (const folder of [f.b, f.a, f.b, f.a]) await f.move(folder)
    expect(asides(f.account(f.a))).toHaveLength(2)
    const inUse = [f.a, f.b].map((folder) => tree(f.account(folder)))
    const bytes = await f.manager.mediaRoots.measureOlderCopies(7)
    expect(bytes).toBeGreaterThan(0)
    expect(await f.manager.mediaRoots.removeOlderCopies(7)).toEqual({ freedBytes: bytes })
    expect([f.a, f.b].map((folder) => tree(f.account(folder)))).toEqual(inUse)
    expect(await f.manager.mediaRoots.measureOlderCopies(7)).toBe(0)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    await f.move(f.b)
    expect(await f.service().resumeVideoTask(1, 7, 'one')).toMatchObject({ taskId: 'one' })
  })

  it('keeps whatever differs from the folder beside it, is gone from there, or is the customer\'s own', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.move(f.a)
    const [aside] = asides(f.account(f.a))
    const [edited, removed] = rows(f.account(f.a)).map((row) => row.relativePath as string)
    const content = fs.readFileSync(path.join(f.account(f.a), edited))
    content[content.length - 1] ^= 1
    fs.writeFileSync(path.join(f.account(f.a), edited), content)
    fs.unlinkSync(path.join(f.account(f.a), removed))
    const before = tree(aside)
    expect(await f.manager.mediaRoots.removeOlderCopies(7)).not.toHaveProperty('remaining')
    const after = tree(aside)
    for (const name of [edited, removed, '客户放的.txt']) expect(after[name]).toBe(before[name])
    expect(after['projects/p1/project.json']).toBeUndefined()
  })

  it('leaves the older contents whole that a cancelled change still has to put back', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    const before = tree(f.a)
    cutPower(f, 'placed')
    await expect(f.move(f.a)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    fs.renameSync(f.a, f.a + '-unplugged')
    await f.manager.mediaRoots.cancelMove(7)
    fs.renameSync(f.a + '-unplugged', f.a)
    // Connected again, but nobody has logged in since.
    expect(await f.manager.mediaRoots.measureOlderCopies(7)).toBe(0)
    expect(await f.manager.mediaRoots.removeOlderCopies(7)).toEqual({ freedBytes: 0 })
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.a)).toEqual(before)
  })

  it('touches nothing while a change of folder is unfinished', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.move(f.a)
    cutPower(f, 'placed')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
    const before = [f.a, f.b].map(tree)
    expect(await f.manager.mediaRoots.measureOlderCopies(7)).toBe(0)
    expect(await f.manager.mediaRoots.removeOlderCopies(7)).toEqual({ freedBytes: 0 })
    expect([f.a, f.b].map(tree)).toEqual(before)
  })
})
