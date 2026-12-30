import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  AppServerRequestError,
  AppServerTimeoutError,
  CodexAppServerClient,
  appServerOptOutNotifications,
  type AppServerProcess,
} from '../../codex-remote-app-server'
import {
  buildCodexAppServerArgv,
  spawnCodexAppServer,
  type SpawnAppServerProcess,
} from '../../codex-remote-process'

class MockChildProcess extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly killCalls: Array<NodeJS.Signals | undefined> = []
  pid: number | undefined

  constructor(pid = 43210) {
    super()
    this.pid = pid
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killCalls.push(signal)
    return true
  }
}

class MockClientProcess extends EventEmitter implements AppServerProcess {
  readonly stdinChunks: string[] = []
  stdinEnded = false
  readonly killSignals: Array<NodeJS.Signals | undefined> = []
  autoExitOnSigkill = false

  readonly stdin = {
    write: (chunk: string) => {
      this.stdinChunks.push(chunk)
      return true
    },
    end: () => {
      this.stdinEnded = true
    },
    on: () => this.stdin,
  }

  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()

  kill(signal?: NodeJS.Signals): boolean {
    this.killSignals.push(signal)
    if (signal === 'SIGKILL' && this.autoExitOnSigkill) {
      queueMicrotask(() => {
        this.emit('exit', null, 'SIGKILL')
      })
    }
    return true
  }
}

describe('codex-remote-process extensions (backward compatible)', () => {
  it('buildCodexAppServerArgv preserves single-arg default and inserts prefixArgs before app-server', () => {
    expect(buildCodexAppServerArgv({ argv: ['--flag'] })).toEqual([
      '--flag',
      'app-server',
      '--listen',
      'stdio://',
    ])
    expect(
      buildCodexAppServerArgv(
        { argv: ['/opt/codex.js'] },
        ['-c', 'model_provider="XingmangAI"'],
      ),
    ).toEqual([
      '/opt/codex.js',
      '-c',
      'model_provider="XingmangAI"',
      'app-server',
      '--listen',
      'stdio://',
    ])
  })

  it('spawnCodexAppServer forwards cwd and non-win32 detachedProcessGroup without changing defaults', async () => {
    const defaultSpawnCalls: Array<{ exe: string; args: readonly string[]; opts: SpawnOptionsWithoutStdio }> = []
    const defaultChild = new MockChildProcess(1001)
    const defaultSpawn: SpawnAppServerProcess = (exe, args, opts) => {
      defaultSpawnCalls.push({ exe, args, opts })
      queueMicrotask(() => defaultChild.emit('spawn'))
      return defaultChild as unknown as ChildProcessWithoutNullStreams
    }

    const procDefault = await spawnCodexAppServer({
      env: { FOO: '1' },
      resolveCommand: async () => ({ executable: 'codex', argv: [] }),
      platform: 'linux',
      spawnProcess: defaultSpawn,
    })
    expect(defaultSpawnCalls[0]).toEqual({
      exe: 'codex',
      args: ['app-server', '--listen', 'stdio://'],
      opts: { env: { FOO: '1' }, windowsHide: true, shell: false },
    })
    procDefault.kill('SIGTERM')
    expect(defaultChild.killCalls).toEqual(['SIGTERM'])

    const customSpawnCalls: Array<{ exe: string; args: readonly string[]; opts: SpawnOptionsWithoutStdio }> = []
    const posixChild = new MockChildProcess(2002)
    const customSpawn: SpawnAppServerProcess = (exe, args, opts) => {
      customSpawnCalls.push({ exe, args, opts })
      queueMicrotask(() => posixChild.emit('spawn'))
      return posixChild as unknown as ChildProcessWithoutNullStreams
    }

    const procPosix = await spawnCodexAppServer({
      env: { FOO: '2' },
      resolveCommand: async () => ({ executable: 'node', argv: ['cli.js'] }),
      platform: 'linux',
      cwd: '/tmp/workspace',
      detachedProcessGroup: true,
      prefixArgs: ['-c', 'check_for_update_on_startup=false'],
      spawnProcess: customSpawn,
    })
    expect(customSpawnCalls[0]).toEqual({
      exe: 'node',
      args: ['cli.js', '-c', 'check_for_update_on_startup=false', 'app-server', '--listen', 'stdio://'],
      opts: {
        env: { FOO: '2' },
        windowsHide: true,
        shell: false,
        cwd: '/tmp/workspace',
        detached: true,
      },
    })

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      expect(procPosix.kill('SIGKILL')).toBe(true)
      expect(killSpy).not.toHaveBeenCalled()
      expect(posixChild.killCalls).toEqual(['SIGKILL'])
      expect(posixChild.killCalls).toHaveLength(1)

      killSpy.mockImplementationOnce(() => {
        throw new Error('ESRCH')
      })
      expect(procPosix.kill('SIGTERM')).toBe(true)
      expect(posixChild.killCalls).toEqual(['SIGKILL', 'SIGTERM'])
      expect(killSpy).not.toHaveBeenCalled()
      posixChild.emit('exit', 0, null)
    } finally {
      killSpy.mockRestore()
    }
  })

  it('uses a direct Windows handle for native chat and reserves taskkill /T for phone remote (I1/I14)', async () => {
    const winChild = new MockChildProcess(7788)
    const killerChild = new MockChildProcess(9999)
    const spawnCalls: Array<{ exe: string; args: readonly string[]; opts: SpawnOptionsWithoutStdio }> = []

    const proc = await spawnCodexAppServer({
      env: { Path: 'ignored' },
      resolveCommand: async () => ({ executable: 'C:\\tools\\codex.exe', argv: [] }),
      platform: 'win32',
      cwd: 'C:\\proj',
      detachedProcessGroup: true,
      resolveWindowsSystemExecutable: (name) => `C:\\Windows\\System32\\${name}`,
      spawnProcess: ((exe: string, args: readonly string[], opts: SpawnOptionsWithoutStdio) => {
        spawnCalls.push({ exe, args, opts })
        if (exe.endsWith('codex.exe')) {
          queueMicrotask(() => winChild.emit('spawn'))
          return winChild as unknown as ChildProcessWithoutNullStreams
        }
        return killerChild as unknown as ChildProcessWithoutNullStreams
      }) as SpawnAppServerProcess,
    })

    expect(spawnCalls[0]?.opts.detached).toBe(true)
    expect(spawnCalls[0]?.opts.cwd).toBe('C:\\proj')

    proc.kill('SIGTERM')
    expect(spawnCalls).toHaveLength(1)
    expect(winChild.killCalls).toEqual(['SIGTERM'])
    winChild.emit('exit', 0, null)
    expect(proc.kill('SIGKILL')).toBe(false)

    const phone = new MockChildProcess(7788)
    const remote = await spawnCodexAppServer({
      env: { Path: 'ignored' },
      resolveCommand: async () => ({ executable: 'codex', argv: [] }),
      platform: 'win32',
      resolveWindowsSystemExecutable: (name) => `C:\\Windows\\System32\\${name}`,
      spawnProcess: (exe, args, opts) => {
        spawnCalls.push({ exe, args, opts })
        if (exe !== 'codex') return killerChild as unknown as ChildProcessWithoutNullStreams
        queueMicrotask(() => phone.emit('spawn'))
        return phone as unknown as ChildProcessWithoutNullStreams
      },
    })
    expect(spawnCalls[1]?.opts.detached).toBeUndefined()
    remote.kill('SIGTERM')
    expect(spawnCalls[2]).toEqual({
      exe: 'C:\\Windows\\System32\\taskkill.exe',
      args: ['/PID', '7788', '/T', '/F'],
      opts: { windowsHide: true, env: { Path: 'ignored' } },
    })
  })
})

describe('codex-remote-app-server extensions', () => {
  it('supports custom clientInfo, optOutNotificationMethods, request signal abort, stopGraceMs, and forceKill', async () => {
    const proc = new MockClientProcess()
    proc.autoExitOnSigkill = true

    const client = new CodexAppServerClient({
      spawn: async () => proc,
      clientVersion: '2.3.4',
      clientInfo: { name: 'xingmang_native_chat', title: '星芒原生对话' },
      optOutNotificationMethods: [],
      stopGraceMs: 25,
      log: () => undefined,
    })

    const startPromise = client.start({
      onNotification: () => undefined,
      onServerRequest: async () => ({}),
      onExit: () => undefined,
    })

    await vi.waitFor(() => expect(proc.stdinChunks.length).toBe(1))
    const initMsg = JSON.parse(proc.stdinChunks[0]!) as { id: string; method: string; params: Record<string, unknown> }
    expect(initMsg.method).toBe('initialize')
    expect(initMsg.params.clientInfo).toEqual({
      name: 'xingmang_native_chat',
      title: '星芒原生对话',
      version: '2.3.4',
    })
    expect((initMsg.params.capabilities as Record<string, unknown>).optOutNotificationMethods).toEqual([])

    proc.stdout.emit('data', `${JSON.stringify({ id: initMsg.id, result: { ok: true } })}\n`)
    await startPromise

    // 1. Pre-aborted signal rejects immediately without writing to child stdin
    const preAborted = new AbortController()
    preAborted.abort(new Error('already aborted'))
    const writtenBeforePreAbort = proc.stdinChunks.length
    await expect(client.request('thread/list', {}, { signal: preAborted.signal })).rejects.toThrow('already aborted')
    expect(proc.stdinChunks.length).toBe(writtenBeforePreAbort)

    // 2. Mid-flight AbortSignal clears timer/pending and rejects immediately
    const midAbort = new AbortController()
    const inFlightReq = client.request('model/list', {}, { timeoutMs: 30_000, signal: midAbort.signal })
    await vi.waitFor(() => expect(proc.stdinChunks.length).toBe(writtenBeforePreAbort + 1))
    const modelReqMsg = JSON.parse(proc.stdinChunks[writtenBeforePreAbort]!) as { id: string }
    midAbort.abort(new Error('cancelled mid-flight'))
    await expect(inFlightReq).rejects.toThrow('cancelled mid-flight')

    // Late response for already-aborted id must be safely ignored
    proc.stdout.emit('data', `${JSON.stringify({ id: modelReqMsg.id, result: { data: [] } })}\n`)

    // 3. Pending request rejected when forceKill() runs and awaits process exit
    const hungReq = client.request('turn/start', { threadId: 't1' }, 10_000)
    await vi.waitFor(() => expect(proc.stdinChunks.length).toBe(writtenBeforePreAbort + 2))
    await client.forceKill()
    await expect(hungReq).rejects.toThrow(AppServerRequestError)
    expect(proc.stdinEnded).toBe(true)
    expect(proc.killSignals).toContain('SIGKILL')
    expect(client.running).toBe(false)
  })

  it('stop() escalates to SIGKILL using custom stopGraceMs and default options remain unchanged', async () => {
    const procDefault = new MockClientProcess()
    const defaultClient = new CodexAppServerClient({
      spawn: async () => procDefault,
      clientVersion: '1.0.0',
      log: () => undefined,
    })
    const startDefault = defaultClient.start({
      onNotification: () => undefined,
      onServerRequest: async () => ({}),
      onExit: () => undefined,
    })
    await vi.waitFor(() => expect(procDefault.stdinChunks.length).toBe(1))
    const defaultInit = JSON.parse(procDefault.stdinChunks[0]!) as { id: string; params: Record<string, unknown> }
    expect(defaultInit.params.clientInfo).toEqual({
      name: 'xingmang_remote',
      title: '星芒手机遥控',
      version: '1.0.0',
    })
    expect((defaultInit.params.capabilities as Record<string, unknown>).optOutNotificationMethods).toEqual([
      ...appServerOptOutNotifications,
    ])
    procDefault.stdout.emit('data', `${JSON.stringify({ id: defaultInit.id, result: {} })}\n`)
    await startDefault

    const timedOutReq = defaultClient.request('ping', {}, 20)
    await expect(timedOutReq).rejects.toThrow(AppServerTimeoutError)
    procDefault.autoExitOnSigkill = true
    await defaultClient.forceKill()

    // Custom stopGraceMs escalation
    const procFast = new MockClientProcess()
    const fastClient = new CodexAppServerClient({
      spawn: async () => procFast,
      clientVersion: '1.0.0',
      stopGraceMs: 20,
      log: () => undefined,
    })
    const startFast = fastClient.start({
      onNotification: () => undefined,
      onServerRequest: async () => ({}),
      onExit: () => undefined,
    })
    await vi.waitFor(() => expect(procFast.stdinChunks.length).toBe(1))
    const fastInit = JSON.parse(procFast.stdinChunks[0]!) as { id: string }
    procFast.stdout.emit('data', `${JSON.stringify({ id: fastInit.id, result: {} })}\n`)
    await startFast

    await fastClient.stop()
    expect(procFast.killSignals[0]).toBe('SIGTERM')
    await vi.waitFor(() => expect(procFast.killSignals).toContain('SIGKILL'))
    procFast.emit('exit', null, 'SIGKILL')
    await fastClient.whenExited()
  })

  it('forceKill(timeoutMs) throws AppServerTimeoutError without leaking exitWaiters when process never exits', async () => {
    const stubProc = new MockClientProcess()
    stubProc.autoExitOnSigkill = false
    const client = new CodexAppServerClient({
      spawn: async () => stubProc,
      clientVersion: '1.0.0',
      log: () => undefined,
    })
    const startP = client.start({
      onNotification: () => undefined,
      onServerRequest: async () => ({}),
      onExit: () => undefined,
    })
    await vi.waitFor(() => expect(stubProc.stdinChunks.length).toBe(1))
    const initMsg = JSON.parse(stubProc.stdinChunks[0]!) as { id: string }
    stubProc.stdout.emit('data', `${JSON.stringify({ id: initMsg.id, result: {} })}\n`)
    await startP

    await expect(client.forceKill(50)).rejects.toThrow(AppServerTimeoutError)
    expect(client.running).toBe(true)

    stubProc.emit('exit', null, 'SIGKILL')
    await client.whenExited()
    expect(client.running).toBe(false)
  })
})
