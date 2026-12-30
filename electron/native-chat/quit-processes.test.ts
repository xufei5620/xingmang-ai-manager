import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnCodexAppServer, type CodexAppServerSpawnOptions } from '../codex-remote-process'
import { spawnClaudeStreamClient } from './claude/stream-client'
import { forceStopNativeChatProcesses, hasNativeChatProcesses, resumeNativeChatProcesses } from './quit-processes'

function fakeChild(pid?: number) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  }) as unknown as ChildProcessWithoutNullStreams
}

function claudeOptions(child: ChildProcessWithoutNullStreams) {
  return {
    resolvedCommand: { executable: 'claude', baseArgv: [] },
    args: [],
    env: {},
    platform: 'win32' as const,
    spawnProcess: vi.fn(() => child),
    execTaskkill: vi.fn(async (_pid: number): Promise<void> => undefined),
  }
}

function codexOptions(child: ChildProcessWithoutNullStreams, overrides: Partial<CodexAppServerSpawnOptions> = {}) {
  return {
    env: {},
    platform: 'win32' as const,
    detachedProcessGroup: false,
    resolveCommand: async () => ({ executable: 'codex', argv: [] }),
    spawnProcess: () => {
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
    ...overrides,
  }
}

afterEach(() => {
  resumeNativeChatProcesses()
  vi.useRealTimers()
  vi.restoreAllMocks()
  expect(hasNativeChatProcesses()).toBe(false)
})

describe('native chat process cleanup', () => {
  it('does not target a recycled Claude pid between exit and the last pipe closing', async () => {
    const child = fakeChild(10101)
    const options = claudeOptions(child)
    const client = await spawnClaudeStreamClient(options)
    child.emit('exit', 0, null)
    expect(hasNativeChatProcesses()).toBe(false)
    await forceStopNativeChatProcesses()
    const stopped = client.forceKill()
    child.emit('close', 0, null)
    await stopped
    expect(options.execTaskkill).not.toHaveBeenCalled()
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('stops both Windows tools during startup without launching a tree killer for Codex', async () => {
    const claude = fakeChild(101)
    const options = claudeOptions(claude)
    const client = await spawnClaudeStreamClient(options)
    const handshake = expect(client.initialize()).rejects.toThrow('exited')
    const codex = fakeChild(202)
    const killer = fakeChild(303)
    const spawnProcess = vi.fn((exe: string) => exe === 'codex' ? codex : killer)
    const opening = spawnCodexAppServer(codexOptions(codex, {
      spawnProcess,
      resolveWindowsSystemExecutable: (name) => 'C:\\Windows\\System32\\' + name,
    }))
    await Promise.resolve()
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    const done = vi.fn()
    const stopping = forceStopNativeChatProcesses().then(done)
    const repeated = forceStopNativeChatProcesses()
    expect(options.execTaskkill).toHaveBeenCalledExactlyOnceWith(101)
    expect(codex.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    codex.emit('spawn')
    const server = await opening
    server.kill('SIGTERM')
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    expect(codex.kill).toHaveBeenLastCalledWith('SIGTERM')
    expect(killer.kill).not.toHaveBeenCalled()
    expect(claude.kill).not.toHaveBeenCalled()
    claude.emit('close', 0, null)
    await handshake
    expect(hasNativeChatProcesses()).toBe(true)
    expect(done).not.toHaveBeenCalled()
    codex.emit('exit', 0, null)
    await Promise.all([stopping, repeated])
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('never signals whole POSIX groups and leaves the phone remote alone', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    const claude = fakeChild(111)
    const codex = fakeChild(222)
    const phone = fakeChild(333)
    await spawnClaudeStreamClient({ ...claudeOptions(claude), platform: 'darwin' })
    await spawnCodexAppServer(codexOptions(codex, { platform: 'linux', detachedProcessGroup: true }))
    const stopping = forceStopNativeChatProcesses()
    await spawnCodexAppServer(codexOptions(phone, { platform: 'linux', detachedProcessGroup: undefined }))
    expect(kill).not.toHaveBeenCalled()
    expect(claude.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect(codex.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect(phone.kill).not.toHaveBeenCalled()
    claude.emit('exit', null, 'SIGKILL')
    codex.emit('exit', null, 'SIGKILL')
    expect(hasNativeChatProcesses()).toBe(false)
    await stopping
    phone.emit('exit', 0, null)
  })

  it('isolates failed child signals without escalating to group signals', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('ESRCH') })
    const first = fakeChild(211)
    const second = fakeChild(212)
    vi.mocked(first.kill).mockImplementation(() => { throw new Error('EPERM') })
    await spawnClaudeStreamClient({ ...claudeOptions(first), platform: 'darwin' })
    await spawnCodexAppServer(codexOptions(second, { platform: 'linux', detachedProcessGroup: true }))
    const stopping = forceStopNativeChatProcesses()
    first.emit('exit', 0, null)
    second.emit('exit', 0, null)
    await stopping
    expect(kill).not.toHaveBeenCalled()
    expect(first.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect(second.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
  })

  it('bounds a stalled Windows tree kill and retries only surviving children on the next quit', async () => {
    vi.useFakeTimers()
    const windows = fakeChild(221)
    const stalled = claudeOptions(windows)
    stalled.execTaskkill.mockReturnValue(new Promise(() => undefined))
    const posix = fakeChild(222)
    const signal = vi.spyOn(process, 'kill').mockReturnValue(true)
    await spawnClaudeStreamClient(stalled)
    await spawnClaudeStreamClient({ ...claudeOptions(posix), platform: 'linux' })
    const first = forceStopNativeChatProcesses()
    await vi.advanceTimersByTimeAsync(999)
    expect(windows.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    windows.emit('exit', 0, null)
    resumeNativeChatProcesses()
    const second = forceStopNativeChatProcesses()
    posix.emit('exit', 0, null)
    await Promise.all([first, second])
    expect(windows.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect(stalled.execTaskkill).toHaveBeenCalledTimes(1)
    expect(signal).not.toHaveBeenCalled()
    expect(vi.mocked(posix.kill).mock.calls).toEqual([['SIGKILL'], ['SIGKILL']])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('releases a rejected Codex launch with no pid or stdio and never targets it', async () => {
    const child = fakeChild()
    Object.assign(child, { stdin: null, stdout: null, stderr: null })
    const release = vi.fn(async () => undefined)
    const opening = spawnCodexAppServer(codexOptions(child, {
      resolveCommand: async () => ({ executable: 'codex', argv: [], release }),
      spawnProcess: () => child,
    }))
    await Promise.resolve()
    const stopping = forceStopNativeChatProcesses()
    child.emit('error', new Error('spawn failed'))
    await expect(opening).rejects.toThrow('Codex 启动失败')
    await stopping
    expect(release).toHaveBeenCalledTimes(1)
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('blocks late launches, releases the old command and reopens only for fresh requests', async () => {
    const child = fakeChild(301)
    const options = claudeOptions(child)
    const release = vi.fn(async () => undefined)
    const stale = spawnCodexAppServer(codexOptions(child, {
      resolveCommand: async () => ({ executable: 'codex', argv: [], release }),
      spawnProcess: options.spawnProcess,
    }))
    const stopping = forceStopNativeChatProcesses()
    const blocked = spawnClaudeStreamClient(options)
    resumeNativeChatProcesses()
    await expect(stale).rejects.toThrow('正在退出')
    await expect(blocked).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    expect(options.spawnProcess).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
    await spawnClaudeStreamClient(options)
    await stopping
    expect(options.execTaskkill).not.toHaveBeenCalled()
    child.emit('exit', 0, null)
  })

  it('ignores failed spawns and never retries old Windows signals against a replacement', async () => {
    const failed = fakeChild()
    const opening = spawnClaudeStreamClient(claudeOptions(failed))
    failed.emit('error', new Error('spawn failed'))
    await expect(opening).rejects.toThrow()
    expect(hasNativeChatProcesses()).toBe(false)
    const claude = fakeChild(401)
    const options = claudeOptions(claude)
    options.execTaskkill.mockRejectedValueOnce(new Error('taskkill failed'))
    await spawnClaudeStreamClient(options)
    const codex = fakeChild(402)
    const killer = fakeChild(403)
    await spawnCodexAppServer(codexOptions(codex, {
      resolveWindowsSystemExecutable: () => 'C:\\Windows\\System32\\taskkill.exe',
      spawnProcess: (exe) => {
        if (exe !== 'codex') return killer
        queueMicrotask(() => codex.emit('spawn'))
        return codex
      },
    }))
    const stopping = forceStopNativeChatProcesses()
    expect(claude.kill).not.toHaveBeenCalled()
    expect(codex.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    codex.emit('exit', 0, null)
    resumeNativeChatProcesses()
    const replacement = fakeChild(402)
    const fresh = claudeOptions(replacement)
    await spawnClaudeStreamClient(fresh)
    killer.emit('exit', 1)
    expect(claude.kill).toHaveBeenCalledTimes(1)
    expect(codex.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    claude.emit('exit', 0, null)
    await stopping
    expect(fresh.execTaskkill).not.toHaveBeenCalled()
    expect(replacement.kill).not.toHaveBeenCalled()
    expect(hasNativeChatProcesses()).toBe(true)
    replacement.emit('exit', 0, null)
  })
})
