import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as bounded from './bounded-file'
import * as recoveryFiles from './recovery-files'
import { png, folders, removeMediaFolders, save, read, tree, fixture, copyTree, works, cutPower } from './media-root-move.test-support'

afterEach(removeMediaFolders)

describe('when a move cannot finish', () => {
  it.each(['.xingmang-media-root.json', 'manifest.json'])('resumes the interrupted first folder document %s', async (name) => {
    const f = fixture()
    await f.manager.takeOver(7)
    const file = path.join(name === 'manifest.json' ? f.account(f.a) : f.a, name)
    const unlink = fs.unlinkSync
    const stop = vi.spyOn(fs, 'unlinkSync').mockImplementation(candidate => {
      if (typeof candidate === 'string' && candidate.startsWith(path.join(path.dirname(file), '.' + name + '.'))
        && candidate.endsWith('.tmp') && fs.lstatSync(candidate).nlink === 2) {
        throw Object.assign(new Error('interrupted'), { code: 'EIO' })
      }
      unlink(candidate)
    })
    await expect(f.manager.chooseFirstRoot(7, f.a)).rejects.toThrow()
    stop.mockRestore()
    const saved = fs.readFileSync(file)
    expect(fs.lstatSync(file).nlink).toBe(2)
    await f.login()
    await f.manager.chooseFirstRoot(7, f.a)
    expect((await f.login()).mediaRoot).toBe('ready')
    expect(fs.lstatSync(file).nlink).toBe(1)
    expect(fs.readFileSync(file)).toEqual(saved)
    await expect(f.move(f.c)).resolves.toMatchObject({ missing: 0 })
  })

  it.each(['roots.json', '.roots.json.bak', 'transaction.json', '.transaction.json.bak'])(
    'finishes an interrupted account publication of %s before reading or moving again', async (name) => {
      const f = fixture()
      await f.manager.takeOver(7)
      const first = name === 'roots.json'
      if (!first) await f.manager.chooseFirstRoot(7, f.a)
      const file = path.join(f.registry, name)
      const unlink = fs.unlinkSync
      const stop = vi.spyOn(fs, 'unlinkSync').mockImplementation((candidate) => {
        if (typeof candidate === 'string' && candidate.startsWith(path.join(f.registry, '.' + name + '.'))
          && candidate.endsWith('.tmp') && fs.lstatSync(candidate).nlink === 2) {
          throw Object.assign(new Error('interrupted'), { code: 'EIO' })
        }
        unlink(candidate)
      })
      await expect(first ? f.manager.chooseFirstRoot(7, f.a) : f.move(f.b)).rejects.toThrow()
      stop.mockRestore()
      expect(fs.lstatSync(file).nlink).toBe(2)
      const { mediaRoot } = await f.login()
      if (mediaRoot === 'moving') await f.manager.mediaRoots.continueMove(7)
      expect((await f.login()).mediaRoot).toBe('ready')
      expect(fs.existsSync(f.transaction)).toBe(false)
      expect(fs.readdirSync(f.registry).some(entry => entry.startsWith('.' + name + '.') && entry.endsWith('.tmp'))).toBe(false)
      await expect(f.move(f.c)).resolves.toMatchObject({ missing: 0 })
      expect((await f.login()).mediaRoot).toBe('ready')
    },
  )

  it('keeps an unfinished download when the change to a new disk does not go through', async () => {
    const f = fixture()
    await f.deliver()
    const online = f.fetchImpl.getMockImplementation()!
    f.fetchImpl.mockImplementation(async (input, init) => String(input).endsWith('/content') ? new Response('gone', { status: 404 }) : online(input, init))
    await expect(f.service().resumeVideoTask(1, 7, 'two')).rejects.toThrow()
    f.fetchImpl.mockImplementation(online)
    const attempts = async () => (await f.records()).map((record) => record.attempt)
    const before = await attempts()
    fs.renameSync(f.a, f.a + '-unplugged')
    vi.spyOn(recoveryFiles, 'publishRecoveryDirectory').mockImplementationOnce(() => { throw new Error('stop') })
    await expect(f.manager.mediaRoots.replaceLost(7, f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(await attempts()).toEqual(before)
    fs.renameSync(f.a + '-unplugged', f.a)
    await f.login()
    f.fetchImpl.mockImplementation(online)
    expect(await f.service().resumeVideoTask(1, 7, 'two')).toMatchObject({ taskId: 'two' })
  })

  it('takes back a download that was on its way to the lost disk', async () => {
    const f = fixture()
    await f.deliver()
    const online = f.fetchImpl.getMockImplementation()!
    f.fetchImpl.mockImplementation(async (input, init) => String(input).endsWith('/content') ? new Response('gone', { status: 404 }) : online(input, init))
    await expect(f.service().resumeVideoTask(1, 7, 'two')).rejects.toThrow()
    f.fetchImpl.mockImplementation(online)
    expect((await f.records()).some((record) => record.attempt)).toBe(true)
    await fs.promises.rm(f.a, { recursive: true })
    await f.manager.mediaRoots.replaceLost(7, f.b)
    await f.login()
    expect(await f.service().resumeVideoTask(1, 7, 'two')).toMatchObject({ taskId: 'two' })
  })

  it('does not bring back what was removed between an interruption and its continuation', async () => {
    const f = fixture()
    await f.deliver()
    const project = (root: string) => path.join(f.account(root), 'projects', 'p1', 'project.json')
    cutPower(f, 'verified')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    fs.unlinkSync(project(f.a))
    await f.manager.mediaRoots.continueMove(7)
    expect(fs.existsSync(project(f.b))).toBe(false)
    expect(works(f.account(f.b))).toEqual(works(f.account(f.a)))
  })

  it('does not promise the old folder when the way back failed as well', async () => {
    const f = fixture()
    await f.deliver()
    cutPower(f, 'copy')
    await expect(f.move(f.b)).rejects.toThrow('搬家停在一半，还没有退回原来的文件夹。请先选择继续或取消。')
    vi.restoreAllMocks()
    expect((await f.login()).mediaRoot).toBe('moving')
  })

  it.each(['copy', 'verified', 'aside', 'placed'] as const)('waits for the customer after a power cut (%s), then continues or cancels', async (step) => {
    const f = fixture()
    await f.deliver()
    // Going back to a used folder is the harder case: it has old contents.
    await f.move(f.b)
    const [oldA, oldB] = [tree(f.a), tree(f.b)]
    cutPower(f, step)
    await expect(f.move(f.a)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b) })
    expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
    // Neither version delivers anything in between.
    await expect(f.service(f.classic()).resumeVideoTask(1, 7, 'two')).rejects.toThrow(/待核对/)
    await expect(f.move(f.c)).rejects.toThrow(/还没有完成/)
    await f.manager.mediaRoots.cancelMove(7)
    expect(tree(f.a)).toEqual(oldA)
    expect(tree(f.b)).toEqual(oldB)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })

    cutPower(f, step)
    await expect(f.move(f.a)).rejects.toThrow()
    vi.restoreAllMocks()
    await f.login()
    expect(await f.manager.mediaRoots.continueMove(7)).toMatchObject({ files: 4, missing: 0 })
    expect(f.table()).toMatchObject({ generation: 3, activeRootId: f.markerOf(f.a) })
    expect(works(f.account(f.a))).toEqual(works(f.account(f.b)))
    expect(tree(f.b)).toEqual(oldB)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it('completes on its own when only the last note was missing, without copying again', async () => {
    const f = fixture()
    await f.deliver()
    cutPower(f, 'switched')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    expect(f.table()).toMatchObject({ generation: 2 })
    f.expire()
    await expect(f.manager.mediaRoots.cancelMove(7)).rejects.toThrow(/已经换到新文件夹/)
    const copy = vi.spyOn(bounded, 'copyBoundedFileExclusive')
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(copy).not.toHaveBeenCalled()
    expect(fs.existsSync(f.transaction)).toBe(false)
    await f.service().resumeVideoTask(1, 7, 'two')
  })

  it('returns to the old folder when the new disk is gone at the very last step', async () => {
    const f = fixture()
    await f.deliver()
    const [table, before] = [f.table(), tree(f.a)]
    cutPower(f, 'switched')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    fs.renameSync(f.b, f.b + '-unplugged')
    expect(await f.login()).toMatchObject({ mediaRoot: 'moving' })
    await expect(f.manager.mediaRoots.continueMove(7)).rejects.toThrow(/没有找到/)
    await f.manager.mediaRoots.cancelMove(7)
    expect(f.table()).toEqual(table)
    expect(tree(f.a)).toEqual(before)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    // The next change works as usual, also into the disk that came back.
    fs.renameSync(f.b + '-unplugged', f.b)
    expect(await f.move(f.b)).toMatchObject({ missing: 0 })
    expect(await f.move(f.c)).toMatchObject({ missing: 0 })
    expect(works(f.account(f.c))).toEqual(works(f.account(f.a)))
  })

  it('finishes on its own when the disk of the last step is connected again', async () => {
    const f = fixture()
    await f.deliver()
    cutPower(f, 'switched')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    fs.renameSync(f.b, f.b + '-unplugged')
    await f.login()
    fs.renameSync(f.b + '-unplugged', f.b)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
    expect(f.table()).toMatchObject({ generation: 2, activeRootId: f.markerOf(f.b) })
  })

  it('lets the customer give up when the new disk is gone, and never pauses the account for good', async () => {
    const f = fixture()
    await f.deliver()
    cutPower(f, 'copy')
    await expect(f.move(f.b)).rejects.toThrow()
    vi.restoreAllMocks()
    fs.renameSync(f.b, f.b + '-unplugged')
    await f.login()
    await expect(f.manager.mediaRoots.continueMove(7)).rejects.toThrow(/没有找到/)
    await f.manager.mediaRoots.cancelMove(7)
    expect(await f.login()).toMatchObject({ mediaRoot: 'ready' })
  })

  it('stops for good on a journal it cannot read, without touching either folder', async () => {
    const f = fixture()
    await f.deliver()
    const before = tree(f.a)
    save(f.transaction, { version: 1 })
    expect(await f.login()).toMatchObject({ mediaRoot: 'unavailable' })
    await expect(f.manager.mediaRoots.cancelMove(7)).rejects.toThrow(/无法核对/)
    await expect(f.manager.mediaRoots.continueMove(7)).rejects.toThrow(/无法核对/)
    expect(tree(f.a)).toEqual(before)
    expect(fs.existsSync(f.transaction)).toBe(true)
  })

  it('refuses links, nested folders, foreign folders and copies of a used folder', async () => {
    const f = fixture()
    await f.deliver()
    await expect(f.move(f.a)).rejects.toThrow(/现在用的/)
    await expect(f.move(path.join(f.a, 'inside'))).rejects.toThrow(/互相包含/)
    save(path.join(f.b, '照片.jpg'), png)
    await expect(f.move(f.b)).rejects.toThrow(/已有别的文件/)
    copyTree(f.a, f.c)
    await expect(f.move(f.c)).rejects.toThrow(/复制件/)
    const linked = path.join(f.base, 'linked')
    fs.mkdirSync(path.join(f.base, 'outside'))
    fs.symlinkSync(path.join(f.base, 'outside'), linked, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(f.move(linked)).rejects.toThrow()
    expect(fs.readdirSync(path.join(f.base, 'outside'))).toEqual([])
    const target = path.join(f.base, 'new')
    fs.linkSync(path.join(f.account(f.a), 'projects', 'p1', 'project.json'), path.join(f.account(f.a), 'projects', 'p1', 'second.json'))
    await expect(f.move(target)).rejects.toThrow(/链接文件/)
    expect(fs.existsSync(f.transaction)).toBe(false)
  })

  it('does not follow the new folder when it is swapped for a link during the copy', async () => {
    const f = fixture()
    await f.deliver()
    const outside = path.join(f.base, 'outside')
    fs.mkdirSync(outside)
    const copy = bounded.copyBoundedFileExclusive
    let swapped = false
    vi.spyOn(bounded, 'copyBoundedFileExclusive').mockImplementation(async (...args) => {
      const result = await copy(...args)
      if (!swapped) {
        swapped = true
        fs.renameSync(f.b, f.b + '-away')
        fs.symlinkSync(outside, f.b, process.platform === 'win32' ? 'junction' : 'dir')
      }
      return result
    })
    await expect(f.move(f.b)).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual([])
    expect(f.table()).toMatchObject({ generation: 1 })
  })
})
