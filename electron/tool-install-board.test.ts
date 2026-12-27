import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createToolInstallBoard, resolveSharedToolInstallBoard } from './tool-install-board'

const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

function temporaryFile(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-install-board-')))
  directories.push(root)
  return path.join(root, 'tool-installs', 'unfinished.json')
}

describe('tool install board', () => {
  it('shows one progress to everybody, and nothing once there is a result', async () => {
    const board = createToolInstallBoard({ filePath: temporaryFile() })
    const changed = vi.fn()
    board.subscribe(changed)
    const run = board.start('codex', 'agents', () => undefined)
    expect(board.current('codex')).toMatchObject({ page: 'agents', kind: 'waiting', percent: null })
    run.report({ kind: 'running', step: 'download', percent: 40 })
    run.report({ percent: 40 })
    expect(board.current('codex')).toMatchObject({ kind: 'running', step: 'download', percent: 40 })
    expect(changed).toHaveBeenCalledTimes(2)
    run.finish()
    run.finish()
    run.report({ percent: 90 })
    expect(board.current('codex')).toBeNull()
    expect(changed).toHaveBeenCalledTimes(3)
    await board.whenSaved()
  })

  it('remembers what was still running when the app went away, however it went away', async () => {
    const filePath = temporaryFile()
    const board = createToolInstallBoard({ filePath })
    board.start('deepseek', 'home', () => undefined)
    board.start('codex', 'agents', () => undefined)
    board.start('claude', 'agents', () => undefined).finish()
    await board.whenSaved()

    const next = createToolInstallBoard({ filePath })
    expect((['deepseek', 'codex', 'claude'] as const).map((id) => next.interrupted(id))).toEqual([true, true, false])
    // 没点「继续安装」就又退出了：下次还要说。
    expect(createToolInstallBoard({ filePath }).interrupted('codex')).toBe(true)

    next.start('codex', 'agents', () => undefined).finish()
    next.forget('deepseek')
    await next.whenSaved()
    const last = createToolInstallBoard({ filePath })
    expect([last.interrupted('codex'), last.interrupted('deepseek')]).toEqual([false, false])
  })

  it('does not take being stopped by quitting for a result', async () => {
    const filePath = temporaryFile()
    const board = createToolInstallBoard({ filePath })
    const run = board.start('codex', 'agents', () => undefined)
    board.close()
    run.finish()
    await board.whenSaved()
    expect(createToolInstallBoard({ filePath }).interrupted('codex')).toBe(true)
  })

  it('goes on as before when quitting is called off', async () => {
    const filePath = temporaryFile()
    const board = createToolInstallBoard({ filePath })
    const codex = board.start('codex', 'agents', () => undefined)
    const claude = board.start('claude', 'agents', () => undefined)
    await board.whenSaved()
    board.close()
    const changed = vi.fn()
    board.subscribe(changed)
    codex.finish()
    claude.report({ kind: 'running', percent: 10 })
    expect(changed).not.toHaveBeenCalled()
    board.reopen()
    board.reopen()
    // 等着退出那一会儿变过的，补说一次。
    expect(changed.mock.calls).toEqual([['codex'], ['claude']])
    claude.report({ percent: 20 })
    expect(changed).toHaveBeenCalledTimes(3)
    await board.whenSaved()
    const next = createToolInstallBoard({ filePath })
    expect([next.interrupted('codex'), next.interrupted('claude')]).toEqual([false, true])
  })

  it('passes a cancel on to the page that started it, unless it can no longer stop', async () => {
    const board = createToolInstallBoard({ filePath: temporaryFile() })
    const cancel = vi.fn()
    expect(board.cancel('codex')).toBe(false)
    const run = board.start('codex', 'home', cancel)
    expect(board.cancel('codex')).toBe(true)
    run.report({ cancellable: false })
    expect(board.cancel('codex')).toBe(false)
    expect(cancel).toHaveBeenCalledTimes(1)
    await board.whenSaved()
  })

  it('ignores a late result of an install that was started again', async () => {
    const board = createToolInstallBoard({ filePath: temporaryFile() })
    const first = board.start('codex', 'home', () => undefined)
    board.start('codex', 'home', () => undefined)
    first.finish()
    expect(board.current('codex')).not.toBeNull()
    await board.whenSaved()
  })

  it('starts clean when the record is damaged, and never stops an install because it cannot be written', async () => {
    const filePath = temporaryFile()
    fs.mkdirSync(path.dirname(filePath))
    fs.writeFileSync(filePath, '{"version":1,"tools":["codex","../../other",7]}')
    expect(createToolInstallBoard({ filePath }).interrupted('codex')).toBe(true)
    fs.writeFileSync(filePath, 'not json')
    expect(createToolInstallBoard({ filePath }).interrupted('codex')).toBe(false)

    const blocked = path.join(path.dirname(filePath), 'a-file')
    fs.writeFileSync(blocked, '')
    const onWriteFailure = vi.fn()
    const board = createToolInstallBoard({ filePath: path.join(blocked, 'unfinished.json'), onWriteFailure })
    board.start('codex', 'home', () => undefined)
    await board.whenSaved()
    expect(onWriteFailure).toHaveBeenCalledTimes(1)
    expect(board.current('codex')).not.toBeNull()
  })

  it('is one and the same for both pages of one app', () => {
    const owner = {}
    const filePath = temporaryFile()
    expect(resolveSharedToolInstallBoard(owner, { filePath })).toBe(resolveSharedToolInstallBoard(owner, { filePath }))
    expect(resolveSharedToolInstallBoard({}, { filePath })).not.toBe(resolveSharedToolInstallBoard(owner, { filePath }))
  })
})
