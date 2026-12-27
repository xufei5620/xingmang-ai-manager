import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as bounded from './bounded-file'
import { copyTree, removeMediaFolders, save, tree, fixture, loseCredential, rows, works, cutPower } from './media-root-move.test-support'

afterEach(removeMediaFolders)

describe('when a move cannot finish', () => {
  it('writes the credential of the folder in use again when a power cut took it', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    const before = tree(f.account(f.b))
    loseCredential(f.account(f.b))
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.account(f.b))).toEqual(before)
  })

  it('keeps a used folder that lost its credential, however many changes ago and with nothing new in it', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.move(f.c)
    await f.move(f.a)
    loseCredential(f.account(f.b))
    const before = tree(f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.b)).toEqual(before)
  })

  it.each(['the last one', 'an earlier one'] as const)('never clears a used folder that lost its credential (%s)', async (which) => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    loseCredential(f.account(f.b))
    await f.make(1)
    save(path.join(f.account(f.b), 'assets', '客户放的.txt'), Buffer.from('mine'))
    await f.move(f.c)
    if (which === 'an earlier one') await f.move(f.a)
    const before = tree(f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.b)).toEqual(before)
  })

  it('keeps works that were made in a folder without credential before its disk was gone', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    loseCredential(f.account(f.b))
    await f.make(2)
    fs.renameSync(f.b, f.b + '-unplugged')
    await f.manager.mediaRoots.replaceLost(7, f.c)
    fs.renameSync(f.b + '-unplugged', f.b)
    const before = tree(f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.b)).toEqual(before)
    expect(rows(f.account(f.c)).length).toBe(rows(f.account(f.b)).length)
  })

  it.each(['copy', 'verified', 'aside', 'placed'] as const)('takes back a cancelled move once its missing target is connected again (%s)', async (step) => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    const [oldA, oldB] = [tree(f.a), tree(f.b)]
    cutPower(f, step)
    await expect(f.move(f.a)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    fs.renameSync(f.a, f.a + '-unplugged')
    await f.manager.mediaRoots.cancelMove(7)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    fs.renameSync(f.a + '-unplugged', f.a)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(tree(f.a)).toEqual(oldA)
    expect(tree(f.b)).toEqual(oldB)
    await f.move(f.a)
    expect(f.table()).toMatchObject({ generation: 3, activeRootId: f.markerOf(f.a) })
  })

  it.each([false, true])('clears a cancelled change at login without reading untouched works again (one edited: %s)', async (edited) => {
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
    await f.login()
    fs.renameSync(f.a + '-unplugged', f.a)
    const work = path.join(f.account(f.a), rows(f.account(f.a)).find((row) => row.relativePath.endsWith('.mp4')).relativePath)
    if (edited) {
      // Same size and the old times, as an editor that keeps them would leave it.
      const [{ atime, mtime }, content] = [fs.statSync(work), fs.readFileSync(work)]
      content[content.length - 1] ^= 1
      fs.writeFileSync(work, content)
      fs.utimesSync(work, atime, mtime)
    }
    const digest = vi.spyOn(bounded, 'readBoundedFileDigest')
    await f.login()
    const read = digest.mock.calls.map(([file]) => file).filter((file) => file.startsWith(f.a))
    vi.restoreAllMocks()
    expect(read).toEqual(edited ? [work] : [])
    if (edited) expect(tree(f.a)).not.toEqual(before)
    else expect(tree(f.a)).toEqual(before)
  })

  it.each(['the folder was copied', 'the clock was set back'] as const)('reads the works again when the time of a file proves nothing (%s)', async (reason) => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    cutPower(f, 'placed')
    await expect(f.move(f.a)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    fs.renameSync(f.a, f.a + '-unplugged')
    await f.manager.mediaRoots.cancelMove(7)
    await f.login()
    fs.renameSync(f.a + '-unplugged', f.a)
    const work = path.join(f.account(f.a), rows(f.account(f.a)).find((row) => row.relativePath.endsWith('.mp4')).relativePath)
    const content = fs.readFileSync(work)
    content[content.length - 1] ^= 1
    fs.writeFileSync(work, content)
    if (reason === 'the folder was copied') {
      copyTree(f.a, f.c)
      fs.rmSync(f.a, { recursive: true })
      copyTree(f.c, f.a)
      // Whatever order the files were copied in, the record may have come last.
      const moves = path.join(f.account(f.a), 'moves', 'v1')
      for (const id of fs.readdirSync(moves)) {
        const record = path.join(moves, id, 'move.json')
        const saved = fs.readFileSync(record)
        fs.unlinkSync(record)
        await new Promise((resolve) => { setTimeout(resolve, 2_100) })
        fs.writeFileSync(record, saved)
      }
    } else {
      const inspect = fs.lstatSync
      vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string, options?: fs.StatSyncOptions) => {
        const stats = inspect(file, options) as unknown as fs.BigIntStats
        if (file === work && options?.bigint) stats.ctimeNs -= 86_400_000_000_000n
        return stats
      }) as unknown as typeof fs.lstatSync)
    }
    await f.login()
    vi.restoreAllMocks()
    expect(fs.readFileSync(work)).toEqual(content)
  })

  it.each(['copy', 'placed'] as const)('uses a new folder again after its move was cancelled without it (%s)', async (step) => {
    const f = fixture()
    await f.deliver()
    cutPower(f, step)
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    fs.renameSync(f.b, f.b + '-unplugged')
    await f.manager.mediaRoots.cancelMove(7)
    fs.renameSync(f.b + '-unplugged', f.b)
    await f.login()
    await f.move(f.b)
    expect(works(f.account(f.b))).toEqual(works(f.account(f.a)))
    expect(fs.readdirSync(path.dirname(f.account(f.b)))).toEqual(['user-7'])
  })

  it('never takes a folder apart that a finished move uses or used', async () => {
    const f = fixture()
    await f.deliver()
    await f.move(f.b)
    await f.move(f.a)
    await f.move(f.c)
    const before = [f.a, f.b, f.c].map(tree)
    await f.login()
    expect([f.a, f.b, f.c].map(tree)).toEqual(before)
  })

  it('respects a lock held by another process, and recovers when that process is killed', async () => {
    const f = fixture()
    await f.deliver()
    const lock = path.join(f.account(f.a), '.canvas.lock')
    const child = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite')
      const db = new DatabaseSync(process.argv[1], { timeout: 0 })
      db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE; PRAGMA user_version=0')
      console.log('held'); setInterval(() => {}, 1000)
    `, lock], { stdio: ['ignore', 'pipe', 'ignore'] })
    try {
      await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', reject) })
      await expect(f.move(f.b)).rejects.toThrow(/正在找回/)
      expect(fs.existsSync(f.transaction)).toBe(false)
    } finally {
      const gone = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGKILL')
      await gone
    }
    await f.move(f.b)
    expect(f.table()).toMatchObject({ generation: 2 })
  })
})
