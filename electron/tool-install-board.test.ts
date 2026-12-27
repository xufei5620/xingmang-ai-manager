import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InstallCancellationOutcome } from './install-cancellation'
import { createToolInstallBoard, resolveSharedToolInstallBoard, type ToolInstallBoard } from './tool-install-board'

const directories: string[] = []
const boards: ToolInstallBoard[] = []

afterEach(async () => {
  // 记录是在后台写的，没写完就删文件夹会删不干净。
  await Promise.all(boards.splice(0).map((board) => board.whenSaved()))
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

function openBoard(options: Parameters<typeof createToolInstallBoard>[0]): ToolInstallBoard {
  const board = createToolInstallBoard(options)
  boards.push(board)
  return board
}

function cancel(): InstallCancellationOutcome {
  return { cancelled: true, reason: null }
}

function temporaryFile(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-install-board-')))
  directories.push(root)
  return path.join(root, 'tool-installs', 'unfinished.json')
}

describe('tool install board', () => {
  it('shows one progress to everybody, and nothing once there is a result', async () => {
    const board = openBoard({ filePath: temporaryFile() })
    const changed = vi.fn()
    board.subscribe(changed)
    const run = board.start('codex', 'agents', cancel)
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
    const board = openBoard({ filePath })
    board.start('deepseek', 'home', cancel)
    board.start('codex', 'agents', cancel)
    board.start('claude', 'agents', cancel).finish()
    await board.whenSaved()

    const next = openBoard({ filePath })
    expect((['deepseek', 'codex', 'claude'] as const).map((id) => next.interrupted(id))).toEqual([true, true, false])
    // 没点「继续安装」就又退出了：下次还要说。
    expect(openBoard({ filePath }).interrupted('codex')).toBe(true)

    next.start('codex', 'agents', cancel).finish()
    next.forget('deepseek')
    await next.whenSaved()
    const last = openBoard({ filePath })
    expect([last.interrupted('codex'), last.interrupted('deepseek')]).toEqual([false, false])
  })

  it('does not take being stopped by quitting for a result', async () => {
    const filePath = temporaryFile()
    const board = openBoard({ filePath })
    const run = board.start('codex', 'agents', cancel)
    board.close()
    run.finish()
    await board.whenSaved()
    expect(openBoard({ filePath }).interrupted('codex')).toBe(true)
  })

  it('goes on as before when quitting is called off', async () => {
    const filePath = temporaryFile()
    const board = openBoard({ filePath })
    const codex = board.start('codex', 'agents', cancel)
    const claude = board.start('claude', 'agents', cancel)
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
    expect(changed.mock.calls.map(([id]) => id)).toEqual(['codex', 'claude'])
    claude.report({ percent: 20 })
    expect(changed).toHaveBeenCalledTimes(3)
    await board.whenSaved()
    const next = openBoard({ filePath })
    expect([next.interrupted('codex'), next.interrupted('claude')]).toEqual([false, true])
  })

  it('passes a cancel on to the page that started it, and brings back what really happened', async () => {
    const board = openBoard({ filePath: temporaryFile() })
    const stop = vi.fn(cancel)
    expect(await board.cancel('codex')).toEqual({ cancelled: false, reason: null })
    const run = board.start('codex', 'home', stop)
    expect(await board.cancel('codex')).toEqual({ cancelled: true, reason: null })
    stop.mockReturnValueOnce({ cancelled: false, reason: '正在写入程序文件' })
    expect(await board.cancel('codex')).toEqual({ cancelled: false, reason: '正在写入程序文件' })
    run.report({ cancellable: false })
    expect(await board.cancel('codex')).toEqual({ cancelled: false, reason: null })
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it('persists an explicit DeepSeek cancellation even if the app exits before cleanup', async () => {
    const filePath = temporaryFile()
    const board = openBoard({ filePath })
    board.start('deepseek', 'agents', cancel)
    await board.cancel('deepseek')
    board.close()
    await board.whenSaved()
    const next = openBoard({ filePath })
    expect(next.deepSeekCancelled()).toBe(true)
    expect(next.interrupted('deepseek')).toBe(false)
    next.forget('deepseek')
    await next.whenSaved()
    expect(openBoard({ filePath }).deepSeekCancelled()).toBe(false)
  })

  it('ignores a refused or superseded DeepSeek cancellation', async () => {
    const filePath = temporaryFile()
    const board = openBoard({ filePath })
    const first = board.start('deepseek', 'home', () => ({ cancelled: false, reason: '正在写入程序文件' }))
    expect((await board.cancel('deepseek')).cancelled).toBe(false)
    first.finish(false)
    expect(board.deepSeekCancelled()).toBe(false)
    board.start('deepseek', 'home', cancel)
    const late = board.cancel('deepseek')
    board.start('deepseek', 'agents', cancel)
    await late
    await board.whenSaved()
    const next = openBoard({ filePath })
    expect(next.deepSeekCancelled()).toBe(false)
    expect(next.interrupted('deepseek')).toBe(true)
  })

  it('tells the other page apart an install that worked from one that stopped', () => {
    const board = openBoard({ filePath: temporaryFile() })
    const changed = vi.fn()
    const codex = board.start('codex', 'home', cancel)
    const claude = board.start('claude', 'home', cancel)
    board.subscribe(changed)
    codex.finish(true)
    claude.finish(false)
    expect(changed.mock.calls).toEqual([['codex', false], ['claude', true]])
  })

  it('says what one page is still getting ready for, and never writes that down', async () => {
    const filePath = temporaryFile()
    const board = createToolInstallBoard({ filePath })
    const changed = vi.fn()
    board.subscribe(changed)
    expect(board.preparing('deepseek')).toBeNull()
    board.prepare('deepseek', null)
    board.prepare('deepseek', 'checking')
    board.prepare('deepseek', 'authorization')
    board.prepare('deepseek', 'authorization')
    expect(board.preparing('deepseek')).toBe('authorization')
    expect(changed.mock.calls.map(([id]) => id)).toEqual(['deepseek', 'deepseek'])
    board.prepare('deepseek', null)
    expect(board.preparing('deepseek')).toBeNull()
    await board.whenSaved()
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('ignores a late result of an install that was started again', () => {
    const board = openBoard({ filePath: temporaryFile() })
    const first = board.start('codex', 'home', cancel)
    board.start('codex', 'home', cancel)
    first.finish()
    expect(board.current('codex')).not.toBeNull()
  })

  it('starts clean when the record is damaged, and never stops an install because it cannot be written', async () => {
    const filePath = temporaryFile()
    fs.mkdirSync(path.dirname(filePath))
    fs.writeFileSync(filePath, '{"version":1,"tools":["codex","../../other",7]}')
    expect(openBoard({ filePath }).interrupted('codex')).toBe(true)
    fs.writeFileSync(filePath, 'not json')
    expect(openBoard({ filePath }).interrupted('codex')).toBe(false)

    const blocked = path.join(path.dirname(filePath), 'a-file')
    fs.writeFileSync(blocked, '')
    const onWriteFailure = vi.fn()
    const board = openBoard({ filePath: path.join(blocked, 'unfinished.json'), onWriteFailure })
    board.start('codex', 'home', cancel)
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
