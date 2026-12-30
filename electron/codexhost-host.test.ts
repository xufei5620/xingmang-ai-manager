import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ForkOptions } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertCodexhostOrdinaryUser,
  assertCodexhostPathSafe,
  buildCodexhostWorkerEnvironment,
  CodexhostHostError,
  createCodexhostHost,
  matchesTrackedChildIdentity,
  resolveCodexhostEngineExecutable,
  resolveCodexhostWorkerBundlePath,
  resolveWindowsGitBashPath,
  type CodexhostHostEvent,
  type CodexhostHostOptions,
  type CodexhostProcessIdentity,
  type CodexhostWorkerProcess,
} from './codexhost-host'

// The host handles failed launches internally. Report any attempt to run a
// real PowerShell probe even if a later retry would have hidden the failure.
const unexpectedProbes: string[] = []
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  return {
    ...real,
    execFile: new Proxy(real.execFile, {
      apply(target, receiver, args) {
        if (path.win32.basename(args[0]).toLowerCase() === 'powershell.exe') {
          unexpectedProbes.push(args[0])
          throw new Error('unexpected PowerShell launch in a unit test')
        }
        return Reflect.apply(target, receiver, args)
      },
    }),
  }
})

const tempDirs: string[] = []

function makeTempDir(prefix = 'codexhost-host-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
  expect(unexpectedProbes.splice(0)).toEqual([])
})

class MockUtilityChild extends EventEmitter implements CodexhostWorkerProcess {
  readonly pid: number
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly sentMessages: unknown[] = []
  killed = false

  constructor(pid = 42001) {
    super()
    this.pid = pid
  }

  postMessage(message: unknown): void {
    this.sentMessages.push(message)
  }

  kill(): boolean {
    this.killed = true
    return true
  }

  emitWorkerMessage(payload: unknown): void {
    this.emit('message', { data: payload })
  }

  emitReady(): void {
    this.emitWorkerMessage({ type: 'ready', pid: this.pid })
  }
}

function createFixtureDirs() {
  const appRoot = makeTempDir('codexhost-app-')
  const stateDir = makeTempDir('codexhost-state-')
  const workDir = makeTempDir('codexhost-cwd-')
  const bundleDir = path.join(appRoot, 'dist-codexhost')
  fs.mkdirSync(bundleDir, { recursive: true })
  fs.writeFileSync(path.join(bundleDir, 'worker.cjs'), 'console.log("stub")\n', 'utf8')
  return { appRoot, stateDir, workDir }
}

describe('codexhost-host', () => {
  it('never imports from vendor/codexhost and resolves bundle path to dist-codexhost/worker.cjs', () => {
    const source = fs.readFileSync(path.join(__dirname, 'codexhost-host.ts'), 'utf8')
    expect(source).not.toMatch(/vendor\/codexhost|vendor\\codexhost/)

    const appRoot = makeTempDir('codexhost-bundle-')
    expect(resolveCodexhostWorkerBundlePath(appRoot)).toBe(
      path.join(appRoot, 'dist-codexhost', 'worker.cjs'),
    )
  })

  it('rejects elevated Windows execution modes and POSIX root accounts', async () => {
    await expect(assertCodexhostOrdinaryUser({
      platform: 'win32',
      windowsCliExecution: { mode: 'trusted-only', elapsedMs: 1 },
    })).rejects.toMatchObject({ code: 'privilegeRejected' })

    await expect(assertCodexhostOrdinaryUser({
      platform: 'win32',
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: true },
    })).rejects.toMatchObject({ code: 'privilegeRejected' })

    await expect(assertCodexhostOrdinaryUser({
      platform: 'win32',
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
    })).resolves.toBeUndefined()

    await expect(assertCodexhostOrdinaryUser({
      platform: 'linux',
      getuid: () => 0,
      geteuid: () => 1000,
    })).rejects.toMatchObject({ code: 'privilegeRejected' })

    await expect(assertCodexhostOrdinaryUser({
      platform: 'darwin',
      getuid: () => 501,
      geteuid: () => 0,
    })).rejects.toMatchObject({ code: 'privilegeRejected' })

    await expect(assertCodexhostOrdinaryUser({
      platform: 'darwin',
      getuid: () => 501,
      geteuid: () => 501,
    })).resolves.toBeUndefined()
  })

  it('builds worker environment from empty base without leaking secrets or injection vars (I2)', () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--require=/tmp/evil.js',
      ELECTRON_RUN_AS_NODE: '1',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      COMSPEC: 'C:\\evil\\cmd.exe',
      PSMODULEPATH: 'C:\\evil\\ps',
      ANTHROPIC_API_KEY: 'sk-ant-leak-999999',
      DEEPSEEK_API_KEY: 'sk-dsh-leak-888888',
      OPENAI_API_KEY: 'sk-openai-leak-777777',
      PATH: 'C:\\attacker\\bin;C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\demo',
      LANG: 'zh_CN.UTF-8',
      NO_PROXY: 'corp.internal',
    }

    const winEnv = buildCodexhostWorkerEnvironment({
      stateDir: 'C:\\Users\\demo\\state',
      platform: 'win32',
      baseEnv: dirtyEnv,
    })

    expect(winEnv.NODE_OPTIONS).toBeUndefined()
    expect(winEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(winEnv.LD_PRELOAD).toBeUndefined()
    expect(winEnv.DYLD_INSERT_LIBRARIES).toBeUndefined()
    expect(winEnv.COMSPEC).toBeUndefined()
    expect(winEnv.PSMODULEPATH).toBeUndefined()
    expect(winEnv.ANTHROPIC_API_KEY).toBeUndefined()
    expect(winEnv.DEEPSEEK_API_KEY).toBeUndefined()
    expect(winEnv.OPENAI_API_KEY).toBeUndefined()
    expect(winEnv.PATH).toBe('C:\\Windows\\System32;C:\\Windows')
    expect(winEnv.NO_PROXY).toBe('corp.internal,127.0.0.1,localhost')
    expect(winEnv.no_proxy).toBe('corp.internal,127.0.0.1,localhost')
    expect(winEnv.XINGMANG_CODEXHOST_STATE_DIR).toBe('C:\\Users\\demo\\state')
    expect(winEnv.XINGMANG_CODEXHOST_REQUIRE_ABSOLUTE_EXECUTABLES).toBe('1')
  })

  it('resolves Claude and DeepSeek executables on host side and releases on invalid shapes', async () => {
    const noopPathCheck = () => undefined

    const nativeClaude = await resolveCodexhostEngineExecutable('claude', {
      platform: 'win32',
      assertPathSafe: noopPathCheck,
      resolveClaudeCommand: async () => ({ executable: 'C:\\Tools\\claude\\claude.exe', argv: [] }),
    })
    expect(nativeClaude).toEqual({ command: 'C:\\Tools\\claude\\claude.exe' })

    const nodeWrappedClaude = await resolveCodexhostEngineExecutable('claude', {
      platform: 'win32',
      assertPathSafe: noopPathCheck,
      resolveClaudeCommand: async () => ({
        executable: 'C:\\Program Files\\nodejs\\node.exe',
        argv: ['C:\\Tools\\claude\\cli.js'],
      }),
    })
    expect(nodeWrappedClaude).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      commandArgs: ['C:\\Tools\\claude\\cli.js'],
      nodeRuntimePath: 'C:\\Program Files\\nodejs\\node.exe',
    })

    const releaseSpy = vi.fn(async () => undefined)
    await expect(resolveCodexhostEngineExecutable('claude', {
      platform: 'win32',
      assertPathSafe: noopPathCheck,
      resolveClaudeCommand: async () => ({
        executable: 'C:\\Tools\\claude\\claude.cmd',
        argv: [],
        release: releaseSpy,
      }),
    })).rejects.toMatchObject({ code: 'executableInvalid' })
    expect(releaseSpy).toHaveBeenCalledTimes(1)

    const dshExe = await resolveCodexhostEngineExecutable('deepseek', {
      platform: 'win32',
      assertPathSafe: noopPathCheck,
      resolveHarnessLaunch: async () => ({
        nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
        entrypoint: 'C:\\AppData\\harness\\dsh\\lib\\bin.js',
      }),
    })
    expect(dshExe).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      commandArgs: ['--no-global-search-paths', 'C:\\AppData\\harness\\dsh\\lib\\bin.js'],
      nodeRuntimePath: 'C:\\Program Files\\nodejs\\node.exe',
    })
  })

  it('executes full utilityProcess lifecycle: open with model context & home dirs, send, approval, stop, close, deleteSession', async () => {
    const { appRoot, stateDir, workDir } = createFixtureDirs()
    const repoRoot = path.resolve(__dirname, '..')
    // Ensure bundled-catalog model resolution can read real bundled catalog when appRoot points to test dir or repoRoot:
    fs.mkdirSync(path.join(appRoot, 'bundled-catalog', 'deepseek-codex-models'), { recursive: true })
    fs.copyFileSync(
      path.join(repoRoot, 'bundled-catalog', 'deepseek-codex-models', 'models.json'),
      path.join(appRoot, 'bundled-catalog', 'deepseek-codex-models', 'models.json'),
    )

    const userDataPath = makeTempDir('codexhost-userdata-')
    const preparedDshHome = path.join(userDataPath, 'harness', 'home-1')
    const preparedSessionsDir = path.join(userDataPath, 'harness', 'sessions-1')

    const forkCalls: Array<{ entry: string; args?: string[]; options?: ForkOptions }> = []
    let currentChild: MockUtilityChild | null = null
    const logs: Array<{ level: string; event: string; message: string }> = []
    const events: CodexhostHostEvent[] = []
    const killTreeSpy = vi.fn()
    const claudeReleaseSpy = vi.fn(async () => undefined)

    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: (entry, args, opts) => {
        forkCalls.push({ entry, args, options: opts })
        const child = new MockUtilityChild(51001)
        currentChild = child
        const originalPost = child.postMessage.bind(child)
        child.postMessage = (msg: unknown) => {
          originalPost(msg)
          const req = msg as Record<string, unknown>
          if (req.type === 'ping') {
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'pong',
              id: req.id,
              pid: child.pid,
              uptimeMs: 12,
              activeSessions: 0,
            }))
          } else if (req.type === 'open') {
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'done',
              requestId: req.id,
              command: 'open',
              sessionId: req.sessionId ?? 'sess-1',
              result: {
                sessionId: req.sessionId ?? 'sess-1',
                engine: req.engine,
                cwd: req.cwd,
                profile: req.profile,
                sessionScope: req.sessionScope,
              },
            }))
          } else if (req.type === 'send') {
            queueMicrotask(() => {
              child.emitWorkerMessage({
                type: 'textDelta',
                sessionId: req.sessionId,
                requestId: req.id,
                turnId: 'turn-1',
                delta: 'Hello ',
              })
              child.emitWorkerMessage({
                type: 'approvalRequest',
                approvalId: 'apr-1',
                sessionId: req.sessionId,
                requestId: req.id,
                toolName: 'exec_command',
                summary: 'Run dir',
                source: 'xingmang-mcp',
              })
            })
          } else if (req.type === 'respondApproval') {
            queueMicrotask(() => {
              child.emitWorkerMessage({
                type: 'done',
                requestId: req.id,
                command: 'respondApproval',
                result: { approvalId: req.approvalId, decision: req.decision },
              })
              const sendReq = child.sentMessages.find(
                (entry): entry is Record<string, unknown> =>
                  typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).type === 'send',
              )
              if (sendReq) {
                child.emitWorkerMessage({
                  type: 'done',
                  requestId: sendReq.id,
                  command: 'send',
                  sessionId: sendReq.sessionId,
                  result: { sessionId: sendReq.sessionId, turnId: 'turn-1', text: 'Hello world' },
                })
              }
            })
          } else if (req.type === 'stop' || req.type === 'close' || req.type === 'deleteSession') {
            // 与真实 worker.ts 一致：stop / close / deleteSession 只带 envelope 级 sessionId，不附带 result。
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'done',
              requestId: req.id,
              command: req.type,
              ...(req.sessionId ? { sessionId: req.sessionId } : {}),
            }))
          } else if (req.type === 'shutdown') {
            queueMicrotask(() => {
              child.emitWorkerMessage({ type: 'shutdown-ack', id: req.id, pid: child.pid })
              child.emit('exit', 0)
            })
          }
        }
        queueMicrotask(() => child.emitReady())
        return child
      },
      killProcessTree: killTreeSpy,
      resolveClaudeCommand: async () => ({
        executable: path.join(workDir, 'claude.exe'),
        argv: [],
        release: claudeReleaseSpy,
      }),
      resolveHarnessLaunch: async () => ({
        nodeExecutable: process.execPath,
        entrypoint: path.join(workDir, 'dsh-bin.js'),
      }),
      prepareHarnessDirs: async () => ({
        dshHome: preparedDshHome,
        sessionsDirectory: preparedSessionsDir,
        userDataPath,
        sessionArgs: [],
      }),
      log: (level, event, message) => {
        logs.push({ level, event, message })
      },
    })

    const unsub = host.subscribe((event) => events.push(event))

    const ping = await host.ping()
    expect(ping.ok).toBe(true)
    expect(ping.pid).toBe(51001)
    expect(forkCalls).toHaveLength(1)
    expect(forkCalls[0].entry).toBe(path.join(appRoot, 'dist-codexhost', 'worker.cjs'))
    expect(forkCalls[0].options?.stdio).toBe('pipe')

    const openedDsh = await host.open({
      sessionId: 'dsh-home-1',
      engine: 'deepseek',
      cwd: workDir,
      sessionScope: 'home',
      model: 'deepseek-flash',
      apiKey: 'sk-secret-value-123456',
      harnessAccount: {
        userDataPath,
        owner: { realmId: 'xm-account', userId: '42' },
        source: 'xingmang-account',
        isCurrent: () => true,
      },
    })
    expect(openedDsh.sessionId).toBe('dsh-home-1')

    const openMsg = currentChild!.sentMessages.find(
      (msg): msg is Record<string, unknown> =>
        typeof msg === 'object' && msg !== null && (msg as Record<string, unknown>).type === 'open',
    )!
    expect(openMsg.contextWindow).toBe(1_048_576)
    expect(openMsg.maxTokens).toBe(393_216)
    expect(openMsg.sessionScope).toBe('home')
    expect(openMsg.dshHomeDir).toBe(preparedDshHome)
    expect(openMsg.sessionsDir).toBe(preparedSessionsDir)
    expect(openMsg.harnessAccount).toBeUndefined()

    const sendPromise = host.send({ sessionId: 'dsh-home-1', text: 'Hi' })
    await vi.waitFor(() => {
      expect(events.some((event) => event.type === 'approvalRequest')).toBe(true)
    })
    await host.respondApproval({ approvalId: 'apr-1', decision: 'allow' })
    const sent = await sendPromise
    expect(sent.text).toBe('Hello world')
    expect(events.some((event) => event.type === 'textDelta' && event.delta === 'Hello ')).toBe(true)

    await expect(host.stop('dsh-home-1')).resolves.toEqual({ sessionId: 'dsh-home-1', stopped: true })
    await expect(host.close('dsh-home-1')).resolves.toEqual({ sessionId: 'dsh-home-1', closed: true })
    await expect(host.deleteSession('dsh-home-1')).resolves.toEqual({ sessionId: 'dsh-home-1', deleted: true })

    // Verify Claude release callback runs on close()
    const openedClaude = await host.open({
      sessionId: 'claude-1',
      engine: 'claude',
      cwd: workDir,
    })
    expect(openedClaude.sessionId).toBe('claude-1')
    expect(host.getState().activeSessions).toContain('claude-1')
    await host.close('claude-1')
    expect(claudeReleaseSpy).toHaveBeenCalledTimes(1)
    expect(host.getState().activeSessions).toEqual([])

    unsub()
    await host.dispose()
    expect(host.getState().status).toBe('disposed')
    expect(killTreeSpy).not.toHaveBeenCalled()
    expect(logs.some((entry) => entry.message.includes('sk-secret-value-123456'))).toBe(false)
  })

  it('rejects in-flight requests and redacts secrets when worker crashes mid-flight, then recovers on next explicit command', async () => {
    const { appRoot, stateDir, workDir } = createFixtureDirs()
    let spawnCount = 0
    const children: MockUtilityChild[] = []
    const events: CodexhostHostEvent[] = []

    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: () => {
        spawnCount += 1
        const child = new MockUtilityChild(60000 + spawnCount)
        children.push(child)
        child.postMessage = (msg: unknown) => {
          child.sentMessages.push(msg)
          const req = msg as Record<string, unknown>
          if (req.type === 'ping') {
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'pong',
              id: req.id,
              pid: child.pid,
              uptimeMs: 5,
              activeSessions: 0,
            }))
          } else if (req.type === 'open') {
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'done',
              requestId: req.id,
              command: 'open',
              sessionId: 'sess-crash',
              result: { sessionId: 'sess-crash', engine: 'claude', cwd: req.cwd, profile: 'default' },
            }))
          } else if (req.type === 'shutdown') {
            queueMicrotask(() => {
              child.emitWorkerMessage({ type: 'shutdown-ack', id: req.id, pid: child.pid })
              child.emit('exit', 0)
            })
          }
          // Notice: 'send' stays pending to test mid-flight crash rejection.
        }
        queueMicrotask(() => child.emitReady())
        return child
      },
      resolveClaudeCommand: async () => ({
        executable: path.join(workDir, 'claude.exe'),
        argv: [],
      }),
    })

    host.subscribe((event) => events.push(event))

    await host.open({
      sessionId: 'sess-crash',
      engine: 'claude',
      cwd: workDir,
      apiKey: 'sk-super-secret-abc123456',
    })

    const sendPromise = host.send({ sessionId: 'sess-crash', text: 'trigger crash' })
    await vi.waitFor(() => {
      expect(children[0].sentMessages.some(
        (m) => typeof m === 'object' && m !== null && (m as Record<string, unknown>).type === 'send',
      )).toBe(true)
    })

    children[0].stderr.write('Fatal leak sk-super-secret-abc123456\n')
    children[0].emit('exit', 137)

    await expect(sendPromise).rejects.toSatisfy((error: unknown) => {
      return error instanceof CodexhostHostError
        && error.code === 'workerCrashed'
        && !error.message.includes('sk-super-secret-abc123456')
    })

    expect(host.getState().status).toBe('crashed')
    expect(host.getState().activeSessions).toEqual([])
    const crashedEvent = events.find((e) => e.type === 'workerCrashed')
    expect(crashedEvent).toBeDefined()
    if (crashedEvent?.type === 'workerCrashed') {
      expect(crashedEvent.message).not.toContain('sk-super-secret-abc123456')
      expect(crashedEvent.code).toBe(137)
    }

    // No background auto-restart happened on its own:
    expect(spawnCount).toBe(1)

    // Subsequent explicit command spawns a fresh worker:
    const recoveredPing = await host.ping()
    expect(spawnCount).toBe(2)
    expect(recoveredPing.pid).toBe(60002)

    await host.dispose()
  })

  it('rejects timed-out commands and force-kills process tree when shutdown hangs', async () => {
    const { appRoot, stateDir } = createFixtureDirs()
    const child = new MockUtilityChild(77001)
    const killTreeSpy = vi.fn()

    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      controlCommandTimeoutMs: 40,
      shutdownTimeoutMs: 40,
      forkWorker: () => {
        // Worker ignores 'ping' and 'shutdown' to exercise timeout & force-kill escalation.
        queueMicrotask(() => child.emitReady())
        return child
      },
      killProcessTree: killTreeSpy,
    })

    await expect(host.ping()).rejects.toMatchObject({ code: 'workerTimeout' })

    await host.dispose()
    expect(child.killed).toBe(true)
    expect(killTreeSpy).toHaveBeenCalledWith(77001)
  })

  it('handles quiesce, suspendForQuit, resumeAfterAbortedQuit, and idempotent dispose cleanly', async () => {
    const { appRoot, stateDir } = createFixtureDirs()
    let spawnCount = 0

    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: () => {
        spawnCount += 1
        const child = new MockUtilityChild(88000 + spawnCount)
        child.postMessage = (msg: unknown) => {
          child.sentMessages.push(msg)
          const req = msg as Record<string, unknown>
          if (req.type === 'ping') {
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'pong',
              id: req.id,
              pid: child.pid,
              uptimeMs: 1,
              activeSessions: 0,
            }))
          } else if (req.type === 'shutdown') {
            queueMicrotask(() => {
              child.emitWorkerMessage({ type: 'shutdown-ack', id: req.id, pid: child.pid })
              child.emit('exit', 0)
            })
          }
        }
        queueMicrotask(() => child.emitReady())
        return child
      },
    })

    await host.ping()
    expect(host.getState().status).toBe('ready')

    await host.quiesce()
    expect(host.getState().status).toBe('idle')
    expect(host.getState().pid).toBeNull()

    await host.suspendForQuit()
    expect(host.getState().status).toBe('suspended')
    await expect(host.ping()).rejects.toMatchObject({ code: 'workerSuspended' })

    host.resumeAfterAbortedQuit()
    expect(host.getState().status).toBe('idle')
    await host.ping()
    expect(spawnCount).toBe(2)

    await Promise.all([host.dispose(), host.dispose()])
    expect(host.getState().status).toBe('disposed')
    await expect(host.ping()).rejects.toMatchObject({ code: 'workerDisposed' })
  })

  it.each([
    ['suspendForQuit', 'suspended', 'workerSuspended'],
    ['dispose', 'disposed', 'workerDisposed'],
    ['quiesce', 'idle', 'accountSwitched'],
  ] as const)('interrupts the pending worker handshake on %s without waiting for ready (X-506)', async (method, status, code) => {
    const worker = new MockUtilityChild(2_147_483_647)
    const forkWorker = vi.fn(() => worker)
    const killProcessTree = vi.fn(() => new Promise<void>(() => {}))
    const kill = vi.spyOn(worker, 'kill')
    const host = createCodexhostHost({
      ...createFixtureDirs(),
      platform: 'win32',
      assertPathSafe: () => undefined,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker,
      killProcessTree,
    })
    vi.useFakeTimers()
    try {
      const request = host.ping().catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(0)
      expect(forkWorker).toHaveBeenCalledTimes(1)
      const stopped = host[method]()
      await vi.advanceTimersByTimeAsync(1_350)
      expect(killProcessTree).toHaveBeenCalledTimes(1)
      expect(killProcessTree).toHaveBeenCalledWith(worker.pid)
      expect(kill).toHaveBeenCalledTimes(1)
      expect(host.getState()).toMatchObject({ status, pid: null, lastError: null })
      await stopped
      worker.emitWorkerMessage({ type: 'ready', pid: 12345 })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await request).toMatchObject({ code })
      expect(forkWorker).toHaveBeenCalledTimes(1)
      expect(killProcessTree).toHaveBeenCalledTimes(1)
      expect(worker.sentMessages).toEqual([])
      expect(host.getState()).toMatchObject({ status, pid: null })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['spawn', 'exit', 'timeout'] as const)('bounds shutdown before a worker PID is available on %s (X-506)', async (outcome) => {
    let pid: number | undefined
    const worker = new MockUtilityChild()
    Object.defineProperty(worker, 'pid', { get: () => pid })
    const kill = vi.spyOn(worker, 'kill')
    const killProcessTree = vi.fn()
    const host = createCodexhostHost({
      ...createFixtureDirs(),
      platform: 'win32',
      assertPathSafe: () => undefined,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: () => worker,
      killProcessTree,
    })
    vi.useFakeTimers()
    try {
      const request = host.ping().catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(0)
      const stopped = host.suspendForQuit()
      worker.emitWorkerMessage({ type: 'ready', pid: 12345 })
      await vi.advanceTimersByTimeAsync(100)
      expect(kill).not.toHaveBeenCalled()
      if (outcome === 'spawn') {
        pid = 2_147_483_647
        worker.emit('spawn')
      } else if (outcome === 'exit') {
        worker.emit('exit', 0)
      }
      await vi.advanceTimersByTimeAsync(outcome === 'timeout' ? 650 : 0)
      expect(host.getState()).toMatchObject({ status: 'suspended', lastError: null })
      await stopped
      expect(await request).toMatchObject({ code: 'workerSuspended' })
      expect(worker.listenerCount('spawn')).toBe(0)
      if (outcome === 'spawn') expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(pid)
      else expect(killProcessTree).not.toHaveBeenCalled()
      expect(kill).toHaveBeenCalledTimes(outcome === 'exit' ? 0 : 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shares startup cleanup across shutdown calls and ignores a racing ready PID (X-506)', async () => {
    const worker = new MockUtilityChild()
    const killProcessTree = vi.fn()
    const host = createCodexhostHost({
      ...createFixtureDirs(),
      platform: 'linux',
      getuid: () => 1000,
      geteuid: () => 1000,
      assertPathSafe: () => undefined,
      forkWorker: () => worker,
      killProcessTree,
    })
    const request = host.ping().catch((error: unknown) => error)
    await new Promise((resolve) => setImmediate(resolve))
    expect(worker.listenerCount('message')).toBe(1)
    const stopped = Promise.all([host.quiesce(), host.suspendForQuit(), host.dispose()])
    worker.emitWorkerMessage({ type: 'ready', pid: 12345 })
    await stopped
    expect(await request).toMatchObject({ code: 'workerDisposed' })
    expect(killProcessTree).toHaveBeenCalledTimes(1)
    expect(killProcessTree).toHaveBeenCalledWith(worker.pid)
    expect(host.getState()).toMatchObject({ status: 'disposed', pid: null, lastError: null })
  })

  it('does not block shutdown on a pre-fork privilege check or launch its stale worker after resume (X-506)', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const forkWorker = vi.fn(() => new MockUtilityChild())
    const host = createCodexhostHost({
      ...createFixtureDirs(),
      platform: 'win32',
      assertPathSafe: () => undefined,
      resolveWindowsExecution: async () => {
        await gate
        return { mode: 'same-user', elapsedMs: 1, highIntegrity: false }
      },
      forkWorker,
      killProcessTree: vi.fn(),
    })
    const request = host.ping().catch((error: unknown) => error)
    const stopped = host.suspendForQuit()
    await new Promise((resolve) => setImmediate(resolve))
    expect(host.getState().status).toBe('suspended')
    await stopped
    host.resumeAfterAbortedQuit()
    release()
    await new Promise((resolve) => setImmediate(resolve))
    expect(forkWorker).not.toHaveBeenCalled()
    expect(await request).toMatchObject({ code: 'accountSwitched' })
    await host.dispose()
  })

  it('does not suspend the host again when quit is aborted before shutdown finishes (X-506)', async () => {
    const host = createCodexhostHost(createFixtureDirs())
    const stopped = host.suspendForQuit()
    host.resumeAfterAbortedQuit()
    await stopped
    expect(host.getState().status).toBe('idle')
    await host.dispose()
  })

  it('validates app.asar bundle paths safely while rejecting traversal, directories, and hardlinks', () => {
    const dir = makeTempDir('codexhost-asar-path-')
    const archivePath = path.join(dir, 'app.asar')
    fs.writeFileSync(archivePath, 'asar-bytes', 'utf8')

    expect(() => assertCodexhostPathSafe(
      path.join(archivePath, 'dist-codexhost', 'worker.cjs'),
      'CodexHost worker 产物',
      { allowAsarInner: true },
    )).not.toThrow()

    expect(() => assertCodexhostPathSafe(
      `${archivePath}${path.sep}..${path.sep}outside.cjs`,
      'CodexHost worker 产物',
      { allowAsarInner: true },
    )).toThrowError(/越界/)

    const fakeAsarDir = path.join(dir, 'dir.asar')
    fs.mkdirSync(fakeAsarDir)
    expect(() => assertCodexhostPathSafe(
      path.join(fakeAsarDir, 'dist-codexhost', 'worker.cjs'),
      'CodexHost worker 产物',
      { allowAsarInner: true },
    )).toThrowError(/普通文件/)

    const hardlinked = path.join(dir, 'hardlinked.asar')
    fs.linkSync(archivePath, hardlinked)
    expect(() => assertCodexhostPathSafe(
      path.join(hardlinked, 'dist-codexhost', 'worker.cjs'),
      'CodexHost worker 产物',
      { allowAsarInner: true },
    )).toThrowError(/硬链接/)
  })

  function createProcessTreeFixture() {
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    }

    const waitForPidDead = async (pid: number, timeoutMs = 2_000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return true
        await new Promise((r) => setTimeout(r, 30))
      }
      return !isPidAlive(pid)
    }

    const createRealWorkerBridge = (scriptPath: string, workerMode: string): {
      forkWorker: () => CodexhostWorkerProcess
      spawnedChildPids: number[]
      workerPids: number[]
      stopWorker: () => void
    } => {
      const spawnedChildPids: number[] = []
      const workerPids: number[] = []
      let current: CodexhostWorkerProcess | undefined
      const forkWorker = (): CodexhostWorkerProcess => {
        const proc = spawn(process.execPath, [scriptPath, workerMode], {
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
          windowsHide: true,
        })
        if (proc.pid) workerPids.push(proc.pid)
        const emitter = new EventEmitter() as CodexhostWorkerProcess & EventEmitter & {
          stdout: PassThrough
          stderr: PassThrough
        }
        const wrapped: CodexhostWorkerProcess = {
          get pid() {
            return proc.pid
          },
          stdout: proc.stdout,
          stderr: proc.stderr,
          postMessage(msg: unknown) {
            if (proc.connected) {
              proc.send(msg as Record<string, unknown>)
            }
          },
          kill() {
            return proc.kill('SIGKILL')
          },
          on(event: string, listener: (...args: any[]) => void) {
            emitter.on(event, listener)
            return wrapped
          },
          off(event: string, listener: (...args: any[]) => void) {
            emitter.off(event, listener)
            return wrapped
          },
          removeListener(event: string, listener: (...args: any[]) => void) {
            emitter.removeListener(event, listener)
            return wrapped
          },
        }
        proc.on('message', (payload: unknown) => {
          const rec = payload as Record<string, unknown>
          if (rec?.type === 'childProcess' && rec.phase === 'spawned' && typeof rec.pid === 'number') {
            spawnedChildPids.push(rec.pid)
          }
          emitter.emit('message', { data: payload })
        })
        proc.on('exit', (code) => {
          emitter.emit('exit', code ?? 1)
        })
        current = wrapped
        return wrapped
      }
      return { forkWorker, spawnedChildPids, workerPids, stopWorker: () => current?.kill() }
    }

    const work = makeTempDir('codexhost-2657-2-')
    const appRoot = path.join(work, 'app')
    const stateDir = path.join(work, 'state')
    const fakeWorkerScript = path.join(work, 'fake-worker.cjs')
    const fakeChildScript = path.join(work, 'fake-child.cjs')
    fs.mkdirSync(path.join(appRoot, 'dist-codexhost'), { recursive: true })
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'dist-codexhost', 'worker.cjs'), '// stub\n', 'utf8')
    fs.writeFileSync(fakeChildScript, 'setInterval(() => {}, 5000);\n', 'utf8')
    fs.writeFileSync(
      fakeWorkerScript,
      [
        'const { spawn } = require("node:child_process");',
        'const mode = process.argv[2];',
        'const childScript = ' + JSON.stringify(fakeChildScript) + ';',
        'const children = [];',
        'const spawnEngineChild = (engine, sessionId) => {',
        '  const detached = process.platform !== "win32";',
        '  const child = spawn(process.execPath, [childScript, engine], { detached, stdio: "ignore", windowsHide: true });',
        '  child.unref();',
        '  children.push(child);',
        '  process.send({ type: "childProcess", phase: "spawned", pid: child.pid, engine, detached, command: process.execPath, startedAtMs: Date.now(), sessionId });',
        '  child.once("exit", () => {',
        '    process.send({ type: "childProcess", phase: "exited", pid: child.pid, engine, detached, command: process.execPath, startedAtMs: Date.now(), sessionId });',
        '  });',
        '  return child;',
        '};',
        'process.send({ type: "ready", pid: process.pid });',
        'process.on("message", (msg) => {',
        '  if (!msg || typeof msg !== "object") return;',
        '  if (msg.type === "open") {',
        '    spawnEngineChild(msg.engine || "claude", msg.sessionId);',
        '    process.send({ type: "done", requestId: msg.id, command: "open", sessionId: msg.sessionId, result: { sessionId: msg.sessionId, engine: msg.engine || "claude", profile: "default" } });',
        '    if (mode === "crash-after-open") {',
        '      setTimeout(() => process.exit(137), 50);',
        '    }',
        '    return;',
        '  }',
        '  if (msg.type === "shutdown") {',
        '    if (mode === "hang-shutdown") return;',
        '    for (const child of children) {',
        '      try { if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch {}',
        '    }',
        '    setTimeout(() => {',
        '      process.send({ type: "shutdown-ack", id: msg.id });',
        '      process.exit(0);',
        '    }, 40);',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    )

    return { work, appRoot, stateDir, fakeWorkerScript, fakeChildScript, createRealWorkerBridge, isPidAlive, waitForPidDead }
  }

  function createWindowsCleanupFixture(
    overrides: Pick<CodexhostHostOptions, 'inspectProcessIdentity' | 'killTrackedChild' | 'killProcessTree'>,
  ) {
    const { appRoot, stateDir } = createFixtureDirs()
    const worker = new MockUtilityChild()
    const log = vi.fn()
    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: () => {
        worker.postMessage = (msg) => {
          const req = msg as { type: string; id: string }
          if (req.type === 'ping') worker.emitWorkerMessage({ type: 'pong', id: req.id })
          if (req.type === 'shutdown' && !overrides.killProcessTree) worker.emit('exit', 0)
        }
        queueMicrotask(() => worker.emitReady())
        return worker
      },
      log,
      ...overrides,
    })
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true })
    const startedAtMs = Date.now()
    const identity = { pid: child.pid!, exists: true, startTimeId: String(startedAtMs), commandLine: process.execPath }
    async function start(reportedStart = startedAtMs) {
      await host.ping()
      worker.emitWorkerMessage({
        type: 'childProcess', phase: 'spawned', pid: child.pid, engine: 'claude',
        command: process.execPath, startedAtMs: reportedStart, sessionId: 'cleanup',
      })
    }
    return { host, worker, child, identity, log, start }
  }

  it.runIf(process.platform === 'win32')('bounds a slow tree command and still checks the remaining child before shutdown returns (X-26-2)', async () => {
    const killTrackedChild = vi.fn(() => { fixture.child.kill() })
    const fixture = createWindowsCleanupFixture({
      killProcessTree: () => new Promise<void>((resolve) => setTimeout(resolve, 900)),
      inspectProcessIdentity: () => fixture.identity,
      killTrackedChild,
    })
    try {
      await fixture.start()
      const start = performance.now()
      await fixture.host.dispose()
      expect(performance.now() - start).toBeLessThan(1_500)
      expect(fixture.worker.killed).toBe(true)
      expect(killTrackedChild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pid: fixture.child.pid }))
      expect(fixture.host.getState().lastError).toBeNull()
    } finally {
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32')('requires the Windows PID, birth time and exact executable together (X-26-2)', () => {
    const child = { pid: 99123, engine: 'claude' as const, detached: false, command: 'C:\\tools\\node.exe', startedAtMs: 1_750_000_000_000 }
    const actual = { pid: child.pid, exists: true, startTimeId: String(child.startedAtMs), commandLine: 'c:/TOOLS/node.exe' }
    expect(matchesTrackedChildIdentity(child, actual)).toBe(true)
    for (const other of [
      { ...actual, pid: child.pid + 1 },
      { ...actual, startTimeId: undefined },
      { ...actual, commandLine: undefined },
      { ...actual, commandLine: 'C:\\elsewhere\\node.exe' },
      { ...actual, commandLine: child.command + '.old' },
      { ...actual, commandLine: 'another.exe ' + child.command },
    ]) {
      expect(matchesTrackedChildIdentity(child, other)).toBe(false)
    }
    expect(matchesTrackedChildIdentity({ ...child, command: '' }, actual)).toBe(false)
    expect(matchesTrackedChildIdentity({ ...child, startedAtMs: NaN }, actual)).toBe(false)
  })

  it.runIf(process.platform === 'win32')('preserves unknown Windows identities across shutdown and retries only until confirmed gone (X-26-2)', async () => {
    const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>()
    const killTrackedChild = vi.fn()
    const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
    try {
      await fixture.start()
      inspect.mockRejectedValue(new Error('inspection unavailable'))
      await fixture.host.quiesce()
      expect(killTrackedChild).not.toHaveBeenCalled()
      expect(fixture.log).toHaveBeenCalledWith('warn', 'codexhost.child.cleanup.incomplete', expect.any(String), expect.any(Object))
      inspect.mockResolvedValue({ ...fixture.identity, commandLine: undefined })
      await fixture.host.dispose()
      expect(killTrackedChild).not.toHaveBeenCalled()
      expect(fixture.host.getState().lastError).toBeTruthy()

      inspect.mockResolvedValue(fixture.identity)
      killTrackedChild.mockImplementationOnce(() => { throw new Error('busy') })
      await fixture.host.dispose()
      expect(killTrackedChild).toHaveBeenCalledTimes(1)
      await fixture.host.dispose()
      expect(killTrackedChild).toHaveBeenCalledTimes(2)
      expect(fixture.host.getState().lastError).toBeTruthy()
      killTrackedChild.mockImplementation(() => { fixture.child.kill() })
      await fixture.host.dispose()
      expect(killTrackedChild).toHaveBeenCalledTimes(3)
      expect(fixture.host.getState().lastError).toBeNull()
      await fixture.host.dispose()
      expect(killTrackedChild).toHaveBeenCalledTimes(3)
    } finally {
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32')('keeps a timed out Windows lookup retryable and ignores its late reply (X-26-2)', async () => {
    let release!: (identity: CodexhostProcessIdentity) => void
    const delayed = new Promise<CodexhostProcessIdentity>((resolve) => { release = resolve })
    const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>().mockReturnValue(delayed)
    const killTrackedChild = vi.fn()
    const fixture = createWindowsCleanupFixture({
      killProcessTree: () => undefined,
      inspectProcessIdentity: inspect,
      killTrackedChild,
    })
    try {
      await fixture.start()
      const start = performance.now()
      const disposed = fixture.host.dispose()
      await vi.waitFor(() => expect(fixture.host.getState().status).toBe('disposed'), { timeout: 1_500 })
      await disposed
      expect(performance.now() - start).toBeLessThan(1_500)
      expect(inspect).toHaveBeenCalled()
      expect(fixture.host.getState().lastError).toBeTruthy()
      release(fixture.identity)
      await new Promise((resolve) => setImmediate(resolve))
      expect(killTrackedChild).not.toHaveBeenCalled()
      inspect.mockResolvedValue({ ...fixture.identity, exists: false })
      await fixture.host.dispose()
      expect(fixture.host.getState().lastError).toBeNull()
      expect(killTrackedChild).not.toHaveBeenCalled()
    } finally {
      release(fixture.identity)
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32')('does not discard a session on an incomplete or misdirected Windows reply (X-26-2)', async () => {
    const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>()
    const killTrackedChild = vi.fn()
    const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
    try {
      await fixture.start()
      inspect.mockResolvedValue({ ...fixture.identity, startTimeId: undefined })
      await expect(fixture.host.forceTerminateSession('cleanup')).rejects.toMatchObject({ code: 'workerTimeout' })
      expect(killTrackedChild).not.toHaveBeenCalled()
      inspect.mockResolvedValue({ pid: fixture.identity.pid + 1, exists: false })
      await expect(fixture.host.forceTerminateSession('cleanup')).rejects.toMatchObject({ code: 'workerTimeout' })
      inspect.mockResolvedValue(fixture.identity)
      killTrackedChild.mockImplementation(() => inspect.mockResolvedValue({ pid: fixture.identity.pid, exists: false }))
      await fixture.host.forceTerminateSession('cleanup')
      expect(killTrackedChild).toHaveBeenCalledTimes(1)
      await fixture.host.dispose()
    } finally {
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32')('retries the original Windows worker handle without replaying a stale tree command (X-26-2)', async () => {
    const { appRoot, stateDir } = createFixtureDirs()
    const proc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true })
    const worker = new MockUtilityChild(proc.pid)
    const killProcessTree = vi.fn()
    const log = vi.fn()
    worker.kill = vi.fn(() => proc.kill()).mockReturnValueOnce(false)
    const host = createCodexhostHost({
      appRoot, stateDir, killProcessTree, log,
      shutdownTimeoutMs: 20,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: () => {
        worker.postMessage = (msg) => {
          const req = msg as { type: string; id: string }
          if (req.type === 'ping') worker.emitWorkerMessage({ type: 'pong', id: req.id })
        }
        queueMicrotask(() => worker.emitReady())
        return worker
      },
    })
    try {
      await host.ping()
      await Promise.all([host.dispose(), host.dispose()])
      expect(host.getState().lastError).toBeTruthy()
      expect(log).toHaveBeenCalledWith('warn', 'codexhost.worker.cleanup.incomplete', expect.any(String), expect.any(Object))
      await host.dispose()
      expect(worker.kill).toHaveBeenCalledTimes(2)
      expect(killProcessTree).toHaveBeenCalledTimes(1)
      expect(host.getState().lastError).toBeNull()
      await vi.waitFor(() => expect(proc.exitCode ?? proc.signalCode).not.toBeNull())
    } finally {
      proc.kill()
    }
  })

  it.runIf(process.platform === 'win32').each(['check', 'close'] as const)(
    'finishes a Windows cleanup retry while a new %s waits for that shutdown (X-26-3)',
    async (command) => {
      const { appRoot, stateDir } = createFixtureDirs()
      const proc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true })
      const old = new MockUtilityChild(proc.pid)
      const next = new MockUtilityChild()
      const workers = [old, next]
      const kill = vi.fn(() => false)
      old.kill = kill
      const host = createCodexhostHost({
        appRoot, stateDir, shutdownTimeoutMs: 20,
        windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
        resolveClaudeCommand: async () => ({ executable: process.execPath, argv: [] }),
        killProcessTree: () => undefined,
        forkWorker: () => {
          const worker = workers.shift()!
          worker.postMessage = (message) => {
            const { type, id } = message as { type: string; id: string }
            worker.sentMessages.push(type)
            if (type === 'ping') worker.emitWorkerMessage({ type: 'pong', id })
            if (type === 'shutdown' && worker === next) worker.emit('exit', 0)
            if (type === 'check' || type === 'close') {
              worker.emitWorkerMessage({ type: 'done', requestId: id, result: { engine: 'claude', status: 'ok' } })
            }
          }
          queueMicrotask(() => worker.emitReady())
          return worker
        },
      })
      try {
        await host.ping()
        await host.quiesce()
        expect(host.getState().lastError).toBeTruthy()
        const retry = host.quiesce()
        expect(kill).toHaveBeenCalledTimes(2)
        const request = command === 'close' ? host.close('cleanup') : host.check({ engine: 'claude' })
        proc.kill()
        await vi.waitFor(() => expect(next.sentMessages).toEqual([command]), { timeout: 1_500 })
        await retry
        await expect(request).resolves.toMatchObject(command === 'close' ? { closed: true } : { status: 'ok' })
        await expect(host.check({ engine: 'claude' })).resolves.toMatchObject({ status: 'ok' })
        await host.dispose()
        expect(host.getState().status).toBe('disposed')
      } finally {
        proc.kill()
      }
    },
  )

  it.runIf(process.platform === 'win32').each(['same', 'other'] as const)(
    'rechecks session ownership when a second Windows child appears for the %s session (X-26-3)',
    async (which) => {
      const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>()
      const killTrackedChild = vi.fn()
      const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
      const second = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true })
      const sessionId = which === 'same' ? 'cleanup' : 'other'
      const startedAtMs = Date.now()
      try {
        await fixture.start()
        inspect.mockImplementationOnce((pid) => {
          fixture.child.kill()
          fixture.worker.emitWorkerMessage({
            type: 'childProcess', phase: 'spawned', pid: second.pid, engine: 'deepseek',
            command: process.execPath, startedAtMs, sessionId,
          })
          return { pid, exists: false }
        })
        if (which === 'same') {
          await expect(fixture.host.forceTerminateSession('cleanup')).rejects.toMatchObject({ code: 'workerTimeout' })
        } else {
          await expect(fixture.host.forceTerminateSession('cleanup')).resolves.toBeUndefined()
        }
        expect(killTrackedChild).not.toHaveBeenCalled()
        expect(process.kill(second.pid!, 0)).toBe(true)
        inspect.mockResolvedValue({ ...fixture.identity, pid: second.pid!, startTimeId: String(startedAtMs) })
        killTrackedChild.mockImplementation(() => {
          second.kill()
          inspect.mockResolvedValue({ pid: second.pid!, exists: false })
        })
        await fixture.host.forceTerminateSession(sessionId)
        expect(killTrackedChild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pid: second.pid }))
        await fixture.host.dispose()
      } finally {
        fixture.child.kill()
        second.kill()
      }
    },
  )

  it.runIf(process.platform === 'win32')('keeps a Windows process born after the worker spawn report unconfirmed on shutdown (X-26-3)', async () => {
    const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>()
    const killTrackedChild = vi.fn()
    const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
    try {
      await fixture.start(Number(fixture.identity.startTimeId) - 250)
      inspect.mockResolvedValue(fixture.identity)
      await fixture.host.dispose()
      expect(killTrackedChild).not.toHaveBeenCalled()
      expect(fixture.host.getState().lastError).toBeTruthy()
      inspect.mockResolvedValue({ pid: fixture.identity.pid, exists: false })
      await fixture.host.dispose()
      expect(fixture.host.getState().lastError).toBeNull()
    } finally {
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32').each(['lookup', 'recheck'] as const)(
    'preserves a Windows session when the image disagrees during %s (X-26-3)',
    async (phase) => {
      const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>()
      const killTrackedChild = vi.fn()
      const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
      try {
        await fixture.start()
        if (phase === 'recheck') inspect.mockResolvedValueOnce(fixture.identity)
        inspect.mockResolvedValue({ ...fixture.identity, commandLine: process.execPath + '.other' })
        await expect(fixture.host.forceTerminateSession('cleanup')).rejects.toMatchObject({ code: 'workerTimeout' })
        expect(killTrackedChild).toHaveBeenCalledTimes(phase === 'recheck' ? 1 : 0)
        inspect.mockClear().mockResolvedValue({ pid: fixture.identity.pid, exists: false })
        await fixture.host.forceTerminateSession('cleanup')
        expect(inspect).toHaveBeenCalledExactlyOnceWith(fixture.identity.pid)
        await fixture.host.dispose()
      } finally {
        fixture.child.kill()
      }
    },
  )

  it.runIf(process.platform === 'win32')('checks a Windows close acknowledgement against the current session records (X-26-3)', async () => {
    const fixture = createWindowsCleanupFixture({})
    try {
      await fixture.start()
      const post = fixture.worker.postMessage
      fixture.worker.postMessage = (message) => {
        const { type, id } = message as { type: string; id: string }
        if (type === 'close') fixture.worker.emitWorkerMessage({ type: 'done', requestId: id })
        else post(message)
      }
      const exit = {
        type: 'childProcess', phase: 'exited', pid: fixture.identity.pid, sessionId: 'cleanup',
        startedAtMs: Number(fixture.identity.startTimeId),
      }
      fixture.worker.emitWorkerMessage({ ...exit, sessionId: 'other' })
      fixture.worker.emitWorkerMessage({ ...exit, startedAtMs: exit.startedAtMs + 1 })
      await expect(fixture.host.close('other')).resolves.toMatchObject({ closed: true })
      await expect(fixture.host.close('cleanup')).resolves.toMatchObject({ closed: false })
      fixture.worker.emitWorkerMessage(exit)
      await expect(fixture.host.close('cleanup')).resolves.toMatchObject({ closed: true })
      await fixture.host.dispose()
    } finally {
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32')('does not accept a different Windows creation time on a cleanup retry (X-26-3)', async () => {
    const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>()
    const killTrackedChild = vi.fn(() => { throw new Error('still busy') })
    const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
    try {
      await fixture.start()
      const birth = Number(fixture.identity.startTimeId)
      inspect.mockResolvedValue({ ...fixture.identity, startTimeId: String(birth - 100) })
      await expect(fixture.host.forceTerminateSession('cleanup')).rejects.toThrow('still busy')
      inspect.mockResolvedValue({ ...fixture.identity, startTimeId: String(birth - 10) })
      await expect(fixture.host.forceTerminateSession('cleanup')).rejects.toMatchObject({ code: 'workerTimeout' })
      await fixture.host.quiesce()
      expect(killTrackedChild).toHaveBeenCalledTimes(1)
      expect(fixture.host.getState().lastError).toBeTruthy()
      inspect.mockResolvedValue({ pid: fixture.identity.pid, exists: false })
      await fixture.host.dispose()
      expect(fixture.host.getState().lastError).toBeNull()
    } finally {
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32')('skips an identical image created after the Windows child was recorded (X-26-2)', async () => {
    const killTrackedChild = vi.fn()
    const fixture = createWindowsCleanupFixture({
      inspectProcessIdentity: () => ({ ...fixture.identity, startTimeId: String(Date.now() + 500) }),
      killTrackedChild,
    })
    try {
      await fixture.start()
      await fixture.host.dispose()
      expect(killTrackedChild).not.toHaveBeenCalled()
      expect(process.kill(fixture.child.pid!, 0)).toBe(true)
    } finally {
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32')('shares the Windows shutdown deadline with an in-flight crash cleanup (X-26-2)', async () => {
    const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>()
    const killTrackedChild = vi.fn()
    const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
    try {
      await fixture.start()
      inspect.mockReturnValue(new Promise<null>(() => {}))
      fixture.worker.emit('exit', 1)
      const start = performance.now()
      await fixture.host.dispose()
      expect(performance.now() - start).toBeLessThan(1_500)
      expect(fixture.host.getState().lastError).toBeTruthy()
      expect(killTrackedChild).not.toHaveBeenCalled()
      inspect.mockResolvedValue(fixture.identity)
      killTrackedChild.mockImplementation(() => { fixture.child.kill() })
      await fixture.host.dispose()
      expect(killTrackedChild).toHaveBeenCalledTimes(1)
      expect(fixture.host.getState().lastError).toBeNull()
    } finally {
      fixture.child.kill()
    }
  })

  it.runIf(process.platform === 'win32')('honors a worker exit report arriving during a session check or termination (X-26-2)', async () => {
    for (const duringCheck of [true, false]) {
      const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>()
      const killTrackedChild = vi.fn()
      const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
      const exit = () => {
        fixture.worker.emitWorkerMessage({
          type: 'childProcess', phase: 'exited', pid: fixture.identity.pid,
          startedAtMs: Number(fixture.identity.startTimeId), sessionId: 'cleanup',
        })
        inspect.mockResolvedValue({ pid: fixture.identity.pid, exists: false })
      }
      try {
        await fixture.start()
        inspect.mockImplementation(() => {
          if (duringCheck) exit()
          return fixture.identity
        })
        killTrackedChild.mockImplementation(exit)
        await expect(fixture.host.forceTerminateSession('cleanup')).resolves.toBeUndefined()
        expect(killTrackedChild).toHaveBeenCalledTimes(duringCheck ? 0 : 1)
        await fixture.host.dispose()
      } finally {
        fixture.child.kill()
      }
    }
  })

  it.runIf(process.platform === 'win32')('clears the Windows retry notice when the last child exits after an aborted quit (X-26-6)', async () => {
    const inspect = vi.fn(() => null)
    const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect })
    try {
      await fixture.start()
      await fixture.host.suspendForQuit()
      expect(fixture.host.getState().lastError).toContain('重试')
      fixture.host.resumeAfterAbortedQuit()
      fixture.child.kill()
      await vi.waitFor(() => expect(fixture.child.exitCode ?? fixture.child.signalCode).not.toBeNull())
      await fixture.host.quiesce()
      expect(inspect).toHaveBeenCalledTimes(1)
      expect(fixture.host.getState().lastError).toBeNull()
    } finally {
      fixture.child.kill()
      await fixture.host.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('shares one Windows cleanup retry across switching, preparing to quit and disposal (X-26-6)', async () => {
    const inspect = vi.fn<NonNullable<CodexhostHostOptions['inspectProcessIdentity']>>().mockResolvedValueOnce(null)
    const killTrackedChild = vi.fn()
    const fixture = createWindowsCleanupFixture({ inspectProcessIdentity: inspect, killTrackedChild })
    try {
      await fixture.start()
      await fixture.host.quiesce()
      expect(fixture.host.getState().lastError).toContain('重试')
      inspect.mockClear().mockResolvedValue(fixture.identity)
      await Promise.all([fixture.host.quiesce(), fixture.host.suspendForQuit(), fixture.host.dispose()])
      expect(inspect).toHaveBeenCalledTimes(1)
      expect(killTrackedChild).toHaveBeenCalledTimes(1)
      expect(fixture.host.getState()).toMatchObject({ status: 'disposed', lastError: expect.stringContaining('重试') })

      killTrackedChild.mockImplementation(() => { fixture.child.kill() })
      await fixture.host.dispose()
      expect(killTrackedChild).toHaveBeenCalledTimes(2)
      expect(fixture.host.getState().lastError).toBeNull()
    } finally {
      fixture.child.kill()
      await fixture.host.dispose()
    }
  })

  // Drive the real line protocol, including the host's choice of PIDs. Only
  // the child we created can be stopped, and only after receiving its PID.
  async function createWindowsProbeFixture(failures: ('unavailable' | 'timeout')[] = []) {
    const childProcess = await import('node:child_process')
    const fixture = createWindowsCleanupFixture({})
    const budgets: number[] = []
    const signals: string[] = []
    const treeCommands: (readonly string[])[] = []
    const now = performance.now.bind(performance)
    let elapsed = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsed)
    const commands = vi.spyOn(childProcess, 'execFile').mockImplementation((file, args, options, callback) => {
      if (path.basename(file).toLowerCase() === 'taskkill.exe') {
        treeCommands.push(args ?? [])
        throw new Error('tree command unavailable')
      }
      if (path.basename(file).toLowerCase() !== 'powershell.exe' || args?.at(-2) !== '-Command') {
        throw new Error('unexpected command')
      }
      const budget = options?.timeout ?? 0
      const failure = failures[budgets.length]
      budgets.push(budget)
      if (failure === 'unavailable') throw new Error('inspector unavailable')

      const probe = new childProcess.ChildProcess()
      if (failure === 'timeout') {
        // Charge exactly the timeout the host passed to execFile. The retry
        // must fit in the original stop deadline, even on a slow runner.
        queueMicrotask(() => {
          elapsed += budget
          callback?.(Object.assign(new Error('inspector timed out'), { killed: true }), '', '')
        })
        return probe
      }

      const stdin = new PassThrough()
      const stdout = new PassThrough()
      probe.stdin = stdin
      probe.stdout = stdout
      const identity = fixture.child.exitCode === null && fixture.child.signalCode === null
        ? fixture.identity
        : { pid: fixture.identity.pid, exists: false }
      const snapshot = JSON.stringify([identity]) + '\n'
      let approved = ''
      stdin.setEncoding('utf8').on('data', line => { approved += line })
      stdin.once('end', () => {
        signals.push(approved)
        if (approved === fixture.identity.pid + '\n') fixture.child.kill()
        callback?.(null, snapshot, '')
      })
      queueMicrotask(() => stdout.end(snapshot))
      return probe
    })
    async function dispose() {
      try {
        fixture.child.kill()
        await fixture.host.dispose()
      } finally {
        commands.mockRestore()
        clock.mockRestore()
      }
    }
    return { ...fixture, budgets, signals, treeCommands, dispose }
  }

  it.runIf(process.platform === 'win32')('checks one simulated Windows probe, its timeout and the approved PID (X-26-6)', async () => {
    const fixture = await createWindowsProbeFixture()
    try {
      await fixture.start()
      await fixture.host.forceTerminateSession('cleanup')
      expect(fixture.budgets).toHaveLength(1)
      expect(fixture.budgets[0]).toBeGreaterThan(1_600)
      expect(fixture.budgets[0]).toBeLessThan(3_000)
      expect(fixture.signals).toEqual([fixture.identity.pid + '\n'])
      await vi.waitFor(() => expect(fixture.child.exitCode ?? fixture.child.signalCode).not.toBeNull())
    } finally {
      await fixture.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('retries a missing Windows session snapshot without stopping the other session (X-26-6)', async () => {
    const fixture = await createWindowsProbeFixture(['unavailable'])
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true })
    const otherStarted = Date.now()
    try {
      await fixture.start()
      fixture.worker.emitWorkerMessage({
        type: 'childProcess', phase: 'spawned', pid: other.pid, engine: 'claude',
        command: process.execPath, startedAtMs: otherStarted, sessionId: 'other',
      })
      await fixture.host.forceTerminateSession('cleanup')
      expect(fixture.budgets).toHaveLength(2)
      expect(fixture.treeCommands).toEqual([['/PID', String(fixture.identity.pid), '/T', '/F']])
      expect(fixture.signals).toEqual([fixture.identity.pid + '\n'])
      await vi.waitFor(() => expect(fixture.child.exitCode ?? fixture.child.signalCode).not.toBeNull())
      expect(process.kill(other.pid!, 0)).toBe(true)
      await fixture.host.forceTerminateSession('cleanup')
      expect(fixture.budgets).toHaveLength(2)
    } finally {
      other.kill()
      await fixture.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('retries a timed-out Windows session snapshot within the remaining stop budget (X-26-8)', async () => {
    const fixture = await createWindowsProbeFixture(['timeout'])
    try {
      await fixture.start()
      await expect(fixture.host.forceTerminateSession('cleanup')).resolves.toBeUndefined()
      expect(fixture.budgets).toHaveLength(2)
      expect(fixture.budgets[0]).toBeGreaterThan(1_600)
      expect(fixture.budgets[1]).toBeGreaterThan(0)
      expect(fixture.budgets[1]).toBeLessThanOrEqual(500)
      expect(fixture.signals).toEqual([fixture.identity.pid + '\n'])
      await vi.waitFor(() => expect(fixture.child.exitCode ?? fixture.child.signalCode).not.toBeNull())
    } finally {
      await fixture.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('keeps the live Windows child pending when both session snapshots time out (X-26-8)', async () => {
    const fixture = await createWindowsProbeFixture(['timeout', 'timeout'])
    try {
      await fixture.start()
      await expect(fixture.host.forceTerminateSession('cleanup')).rejects.toMatchObject({ code: 'workerTimeout' })
      expect(fixture.budgets).toHaveLength(2)
      expect(fixture.signals).toEqual([])
      expect(fixture.treeCommands).toEqual([])
      expect(process.kill(fixture.child.pid!, 0)).toBe(true)
      await fixture.host.forceTerminateSession('cleanup')
      expect(fixture.budgets).toHaveLength(3)
      expect(fixture.signals).toEqual([fixture.identity.pid + '\n'])
      await vi.waitFor(() => expect(fixture.child.exitCode ?? fixture.child.signalCode).not.toBeNull())
    } finally {
      await fixture.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('does not signal a live Windows session with an inconsistent spawn time (X-26-6)', async () => {
    const fixture = await createWindowsProbeFixture()
    try {
      await fixture.start(Number(fixture.identity.startTimeId) - 250)
      await expect(fixture.host.forceTerminateSession('cleanup')).rejects.toMatchObject({ code: 'workerTimeout' })
      expect(fixture.treeCommands).toEqual([])
      expect(fixture.signals).toEqual(['\n'])
      expect(process.kill(fixture.child.pid!, 0)).toBe(true)
      fixture.child.kill()
      await vi.waitFor(() => expect(fixture.child.exitCode ?? fixture.child.signalCode).not.toBeNull())
      await fixture.host.forceTerminateSession('cleanup')
    } finally {
      await fixture.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('checks, stops and confirms a Windows fixture child through the held handle when taskkill fails (X-26-4)', async () => {
    const fixture = await createWindowsProbeFixture()
    try {
      await fixture.start()
      await expect(fixture.host.forceTerminateSession('cleanup')).resolves.toBeUndefined()
      expect(fixture.treeCommands).toEqual([['/PID', String(fixture.identity.pid), '/T', '/F']])
      expect(fixture.signals).toEqual([fixture.identity.pid + '\n'])
      await vi.waitFor(() => expect(fixture.child.exitCode ?? fixture.child.signalCode).not.toBeNull())
    } finally {
      await fixture.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('uses the Windows inspector for a live fixture child left after a worker exits (X-26-2)', async () => {
    const fixture = await createWindowsProbeFixture()
    try {
      await fixture.start()
      await fixture.host.dispose()
      expect(fixture.host.getState().lastError).toBeNull()
      expect(fixture.signals).toEqual([fixture.identity.pid + '\n'])
      await vi.waitFor(() => expect(fixture.child.exitCode ?? fixture.child.signalCode).not.toBeNull())
    } finally {
      await fixture.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('reaps a hung Windows worker and its children even if PowerShell never replies (X-26)', async () => {
    const { work, appRoot, stateDir, fakeWorkerScript, createRealWorkerBridge, waitForPidDead } = createProcessTreeFixture()
    const bridge = createRealWorkerBridge(fakeWorkerScript, 'hang-shutdown')
    const inspectProcessIdentity = vi.fn(() => new Promise<null>(() => {}))
    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: bridge.forkWorker,
      resolveClaudeCommand: async () => ({ executable: process.execPath, argv: [] }),
      inspectProcessIdentity,
    })
    try {
      await host.open({ sessionId: 'hung', engine: 'claude', cwd: work })
      expect(bridge.spawnedChildPids).toHaveLength(1)
      const disposed = host.dispose()
      await vi.waitFor(() => expect(host.getState().status).toBe('disposed'), { timeout: 1_500 })
      await disposed
      expect(inspectProcessIdentity).not.toHaveBeenCalled()
      for (const pid of [...bridge.workerPids, ...bridge.spawnedChildPids]) {
        expect(await waitForPidDead(pid)).toBe(true)
      }
    } finally {
      bridge.stopWorker()
    }
  })

  it.runIf(process.platform === 'win32')('uses the Windows worker PID before killing the worker and checks surviving children on failure (X-26)', async () => {
    const { appRoot, stateDir } = createFixtureDirs()
    const worker = new MockUtilityChild()
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true })
    const events: string[] = []
    const killTrackedChild = vi.fn()
    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      shutdownTimeoutMs: 20,
      forkWorker: () => {
        worker.postMessage = (msg) => {
          const req = msg as { type: string; id: string }
          if (req.type === 'ping') worker.emitWorkerMessage({ type: 'pong', id: req.id })
        }
        queueMicrotask(() => worker.emitWorkerMessage({ type: 'ready', pid: worker.pid + 1 }))
        return worker
      },
      killProcessTree: (pid) => {
        events.push(`tree ${pid} ${worker.killed}`)
        throw new Error('taskkill failed')
      },
      inspectProcessIdentity: (pid) => {
        events.push(`inspect ${pid} ${worker.killed}`)
        return { pid, exists: true, startTimeId: '1000000000000', commandLine: process.execPath }
      },
      killTrackedChild,
    })
    try {
      await host.ping()
      worker.emitWorkerMessage({
        type: 'childProcess', phase: 'spawned', pid: bystander.pid,
        engine: 'claude', command: process.execPath, startedAtMs: Date.now(),
      })
      await host.dispose()
      expect(events).toEqual([`tree ${worker.pid} false`, `inspect ${bystander.pid} true`])
      expect(killTrackedChild).not.toHaveBeenCalled()
      expect(process.kill(bystander.pid!, 0)).toBe(true)
    } finally {
      bystander.kill()
    }
  })

  it('tracks real OS child processes across graceful exit, hung force-kill (<1.5s), and worker crash while refusing reused PIDs (2657-2)', async () => {
    const { work, appRoot, stateDir, fakeWorkerScript, fakeChildScript, createRealWorkerBridge, isPidAlive, waitForPidDead } = createProcessTreeFixture()
    const cleanTrackedLeftovers: number[] = []
    try {
      // Scenario 1: graceful shutdown leaves 0 child processes and completes fast
      const bridge1 = createRealWorkerBridge(fakeWorkerScript, 'graceful')
      const host1 = createCodexhostHost({
        appRoot,
        stateDir,
        windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
        forkWorker: bridge1.forkWorker,
        resolveClaudeCommand: async () => ({ executable: process.execPath, argv: [] }),
        resolveHarnessLaunch: async () => ({ nodeExecutable: process.execPath, entrypoint: fakeChildScript }),
      })
      await host1.open({ sessionId: 'g-claude', engine: 'claude', cwd: work })
      await host1.open({ sessionId: 'g-dsh', engine: 'deepseek', cwd: work })
      cleanTrackedLeftovers.push(...bridge1.spawnedChildPids)
      expect(bridge1.spawnedChildPids.length).toBe(2)
      const gStart = Date.now()
      await host1.dispose()
      expect(Date.now() - gStart).toBeLessThan(1_500)
      for (const pid of bridge1.spawnedChildPids) {
        expect(await waitForPidDead(pid)).toBe(true)
      }

      // Scenario 2: worker hangs on shutdown -> host force-kills both detached children under 1.5s using real default inspector+killer
      const bridge2 = createRealWorkerBridge(fakeWorkerScript, 'hang-shutdown')
      const host2 = createCodexhostHost({
        appRoot,
        stateDir,
        windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
        forkWorker: bridge2.forkWorker,
        resolveClaudeCommand: async () => ({ executable: process.execPath, argv: [] }),
        resolveHarnessLaunch: async () => ({ nodeExecutable: process.execPath, entrypoint: fakeChildScript }),
      })
      await host2.open({ sessionId: 'h-claude', engine: 'claude', cwd: work })
      await host2.open({ sessionId: 'h-dsh', engine: 'deepseek', cwd: work })
      cleanTrackedLeftovers.push(...bridge2.spawnedChildPids)
      expect(bridge2.spawnedChildPids.length).toBe(2)
      const fStart = Date.now()
      await host2.dispose()
      expect(Date.now() - fStart).toBeLessThan(1_500)
      for (const pid of bridge2.spawnedChildPids) {
        expect(await waitForPidDead(pid)).toBe(true)
      }

      // Scenario 3: worker crashes leaving detached child orphaned -> host cleans up orphaned child
      const bridge3 = createRealWorkerBridge(fakeWorkerScript, 'crash-after-open')
      const host3 = createCodexhostHost({
        appRoot,
        stateDir,
        windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
        forkWorker: bridge3.forkWorker,
        resolveClaudeCommand: async () => ({ executable: process.execPath, argv: [] }),
      })
      const crashedEvents: CodexhostHostEvent[] = []
      host3.subscribe((evt) => crashedEvents.push(evt))
      await host3.open({ sessionId: 'c-claude', engine: 'claude', cwd: work })
      cleanTrackedLeftovers.push(...bridge3.spawnedChildPids)
      await vi.waitFor(() => {
        expect(crashedEvents.some((e) => e.type === 'workerCrashed')).toBe(true)
      })
      await host3.dispose()
      for (const pid of bridge3.spawnedChildPids) {
        expect(await waitForPidDead(pid)).toBe(true)
      }

      // Scenario 4: PID reuse identity checks reject stale startTimeId, mismatched command, or missing identity fields
      const childMeta = {
        pid: 99123,
        engine: 'claude' as const,
        detached: true,
        command: process.execPath,
        startedAtMs: 1_750_000_000_000,
      }
      expect(matchesTrackedChildIdentity(childMeta, {
        pid: 99123,
        exists: true,
        startTimeId: '1750000001000',
        commandLine: process.execPath,
      })).toBe(true)
      expect(matchesTrackedChildIdentity(childMeta, {
        pid: 99123,
        exists: true,
        startTimeId: '1750000060000',
        commandLine: process.execPath,
      })).toBe(false)
      expect(matchesTrackedChildIdentity(childMeta, {
        pid: 99123,
        exists: true,
        startTimeId: '1750000001000',
        commandLine: 'unrelated-app.exe --daemon',
      })).toBe(false)
      expect(matchesTrackedChildIdentity(childMeta, {
        pid: 99123,
        exists: true,
      })).toBe(false)

      // Host must never kill an unrelated live PID on mismatch
      const bystander = spawn(process.execPath, [fakeChildScript], { stdio: 'ignore', windowsHide: true })
      try {
        const killSpy = vi.fn()
        let hostChild!: MockUtilityChild
        const hostReuse = createCodexhostHost({
          appRoot,
          stateDir,
          windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
          forkWorker: () => {
            hostChild = new MockUtilityChild(90500)
            hostChild.postMessage = (msg: unknown) => {
              hostChild.sentMessages.push(msg)
              const req = msg as Record<string, unknown>
              if (req.type === 'shutdown') {
                hostChild.emitWorkerMessage({ type: 'shutdown-ack', id: req.id })
                hostChild.emit('exit', 0)
              }
            }
            queueMicrotask(() => hostChild.emitReady())
            return hostChild
          },
          inspectProcessIdentity: async (pid) => ({
            pid,
            exists: true,
            startTimeId: '1000000000000',
            commandLine: 'other-unrelated-tool.exe',
          }),
          killTrackedChild: killSpy,
        })
        await hostReuse.ping().catch(() => undefined)
        hostChild.emitWorkerMessage({
          type: 'childProcess',
          phase: 'spawned',
          pid: bystander.pid!,
          engine: 'claude',
          detached: false,
          command: 'claude.exe',
          startedAtMs: Date.now(),
        })
        await hostReuse.dispose()
        expect(killSpy).not.toHaveBeenCalled()
        expect(isPidAlive(bystander.pid!)).toBe(true)
      } finally {
        try { bystander.kill('SIGKILL') } catch {}
      }
    } finally {
      for (const pid of cleanTrackedLeftovers) {
        try { process.kill(pid, 'SIGKILL') } catch {}
      }
    }
  })

  it('dispatches stop for aborted/timed-out send and close for aborted/timed-out open & resume without further upstream commands (2657-3)', async () => {
    const { appRoot, stateDir, workDir } = createFixtureDirs()
    const releaseSpies: Array<ReturnType<typeof vi.fn<() => Promise<void>>>> = []
    let workerChild!: MockUtilityChild

    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: () => {
        workerChild = new MockUtilityChild(91001)
        workerChild.postMessage = (msg: unknown) => {
          workerChild.sentMessages.push(msg)
          const req = msg as Record<string, unknown>
          if (req.type === 'ping') {
            queueMicrotask(() => workerChild.emitWorkerMessage({
              type: 'pong',
              id: req.id,
              pid: workerChild.pid,
              uptimeMs: 1,
              activeSessions: 0,
            }))
          } else if (req.type === 'shutdown') {
            workerChild.emitWorkerMessage({ type: 'shutdown-ack', id: req.id })
            workerChild.emit('exit', 0)
          }
        }
        queueMicrotask(() => workerChild.emitReady())
        return workerChild
      },
      resolveClaudeCommand: async () => {
        const release = vi.fn(async () => undefined)
        releaseSpies.push(release)
        return { executable: process.execPath, argv: [], release }
      },
    })

    await host.ping()

    // 1. Aborted send -> emits stop for sessionId
    const sendAbort = new AbortController()
    const sendPromise = host.send({
      sessionId: 'sess-abort-send',
      text: 'long query',
      signal: sendAbort.signal,
    })
    await vi.waitFor(() => {
      expect(workerChild.sentMessages.some((m) => (m as Record<string, unknown>).type === 'send')).toBe(true)
    })
    sendAbort.abort()
    await expect(sendPromise).rejects.toMatchObject({ code: 'workerTimeout' })
    expect(workerChild.sentMessages.some((m) => {
      const r = m as Record<string, unknown>
      return r.type === 'stop' && r.sessionId === 'sess-abort-send'
    })).toBe(true)

    // 2. Timed-out send -> emits stop
    await expect(host.send({
      sessionId: 'sess-timeout-send',
      text: 'timeout query',
      timeoutMs: 25,
    })).rejects.toMatchObject({ code: 'workerTimeout' })
    expect(workerChild.sentMessages.some((m) => {
      const r = m as Record<string, unknown>
      return r.type === 'stop' && r.sessionId === 'sess-timeout-send'
    })).toBe(true)

    // 3. Aborted open (even when sessionId omitted by caller) -> generates sessionId and emits close(sessionId) + releases resource
    const openAbort = new AbortController()
    const openPromise = host.open({
      engine: 'claude',
      cwd: workDir,
      signal: openAbort.signal,
    })
    await vi.waitFor(() => {
      expect(workerChild.sentMessages.some((m) => (m as Record<string, unknown>).type === 'open')).toBe(true)
    })
    const openSent = workerChild.sentMessages.find((m) => (m as Record<string, unknown>).type === 'open') as Record<string, unknown>
    expect(typeof openSent.sessionId).toBe('string')
    openAbort.abort()
    await expect(openPromise).rejects.toMatchObject({ code: 'workerTimeout' })
    expect(workerChild.sentMessages.some((m) => {
      const r = m as Record<string, unknown>
      return r.type === 'close' && r.sessionId === openSent.sessionId
    })).toBe(true)
    expect(releaseSpies[0]).toHaveBeenCalledTimes(1)

    // 4. Timed-out resume -> emits close(sessionId) + releases resource
    await expect(host.resume({
      sessionId: 'sess-timeout-resume',
      engine: 'claude',
      cwd: workDir,
      requestTimeoutMs: 25,
    })).rejects.toMatchObject({ code: 'workerTimeout' })
    expect(workerChild.sentMessages.some((m) => {
      const r = m as Record<string, unknown>
      return r.type === 'close' && r.sessionId === 'sess-timeout-resume'
    })).toBe(true)
    expect(releaseSpies[1]).toHaveBeenCalledTimes(1)
    expect(host.getState().activeSessions).toEqual([])

    const countBeforeEnd = workerChild.sentMessages.length
    await new Promise((r) => setTimeout(r, 40))
    expect(workerChild.sentMessages.length).toBe(countBeforeEnd)

    await host.dispose()
  })

  it('aborts in-flight open and resume at every await gate when quiesce switches accounts, without spawning worker or posting commands (2657-4)', async () => {
    const createDeferred = <T>() => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }

    for (const op of ['open', 'resume'] as const) {
      for (const gate of ['ordinaryUser', 'harnessDirs', 'resolveExe', 'ensureWorker'] as const) {
        const isWindowsOrdinaryGate = gate === 'ordinaryUser' || gate === 'ensureWorker'
        const { appRoot, stateDir, workDir } = createFixtureDirs()
        const ordinaryGate = createDeferred<{ mode: 'same-user'; elapsedMs: number; highIntegrity: boolean }>()
        const dirsGate = createDeferred<{ dshHome: string; sessionsDirectory: string; sessionArgs: string[] }>()
        const exeGate = createDeferred<{ executable: string; argv: readonly string[]; release: () => Promise<void> }>()
        const releaseSpy = vi.fn(async () => undefined)
        const forkSpy = vi.fn()
        let ordinaryCalls = 0
        let harnessEntered = false
        let exeEntered = false

        const host = createCodexhostHost({
          appRoot,
          stateDir,
          ...(isWindowsOrdinaryGate
            ? {
                platform: 'win32' as const,
                assertPathSafe: () => undefined,
              }
            : {}),
          resolveWindowsExecution: async () => {
            ordinaryCalls += 1
            if (gate === 'ordinaryUser' && ordinaryCalls === 1) {
              return await ordinaryGate.promise
            }
            if (gate === 'ensureWorker' && ordinaryCalls >= 2) {
              return await ordinaryGate.promise
            }
            return { mode: 'same-user', elapsedMs: 1, highIntegrity: false }
          },
          prepareHarnessDirs: async () => {
            if (gate === 'harnessDirs') {
              harnessEntered = true
              return await dirsGate.promise
            }
            const dshHome = path.join(stateDir, 'dsh-home')
            const sessionsDirectory = path.join(stateDir, 'dsh-sessions')
            fs.mkdirSync(dshHome, { recursive: true })
            fs.mkdirSync(sessionsDirectory, { recursive: true })
            return { dshHome, sessionsDirectory, sessionArgs: [] }
          },
          resolveClaudeCommand: async () => {
            if (gate === 'resolveExe') {
              exeEntered = true
              return await exeGate.promise
            }
            return {
              executable: isWindowsOrdinaryGate ? 'C:\\codexhost-nonexistent-gate\\claude.exe' : process.execPath,
              argv: [],
              release: releaseSpy,
            }
          },
          resolveHarnessLaunch: async () => ({
            nodeExecutable: process.execPath,
            entrypoint: path.join(workDir, 'dsh-bin.js'),
          }),
          forkWorker: () => {
            forkSpy()
            return new MockUtilityChild(92000)
          },
        })

        const isDeepseekGate = gate === 'harnessDirs'
        const targetCwd = isWindowsOrdinaryGate ? 'C:\\codexhost-nonexistent-gate\\work' : workDir
        const promise = op === 'open'
          ? host.open({
              sessionId: `g4-${op}-${gate}`,
              engine: isDeepseekGate ? 'deepseek' : 'claude',
              cwd: targetCwd,
              sessionScope: 'home',
              harnessAccount: {
                userDataPath: stateDir,
                owner: { realmId: 'xm-account', userId: '1' },
                source: 'xingmang-account',
                isCurrent: () => true,
              },
            })
          : host.resume({
              sessionId: `g4-${op}-${gate}`,
              engine: isDeepseekGate ? 'deepseek' : 'claude',
              cwd: targetCwd,
              sessionScope: 'home',
              harnessAccount: {
                userDataPath: stateDir,
                owner: { realmId: 'xm-account', userId: '1' },
                source: 'xingmang-account',
                isCurrent: () => true,
              },
            })

        await vi.waitFor(() => {
          if (gate === 'ordinaryUser') expect(ordinaryCalls).toBeGreaterThanOrEqual(1)
          else if (gate === 'harnessDirs') expect(harnessEntered).toBe(true)
          else if (gate === 'resolveExe') expect(exeEntered).toBe(true)
          else expect(ordinaryCalls).toBeGreaterThanOrEqual(2)
        })
        const quiescePromise = host.quiesce()

        ordinaryGate.resolve({ mode: 'same-user', elapsedMs: 1, highIntegrity: false })
        const dshHome = path.join(stateDir, 'dsh-home')
        const sessionsDirectory = path.join(stateDir, 'dsh-sessions')
        fs.mkdirSync(dshHome, { recursive: true })
        fs.mkdirSync(sessionsDirectory, { recursive: true })
        dirsGate.resolve({ dshHome, sessionsDirectory, sessionArgs: [] })
        exeGate.resolve({ executable: process.execPath, argv: [], release: releaseSpy })

        await quiescePromise
        const caught = await promise.then(
          () => null,
          (err: unknown) => err,
        )
        expect(caught).toBeInstanceOf(CodexhostHostError)
        expect((caught as CodexhostHostError).code).toBe('accountSwitched')
        expect((caught as CodexhostHostError).message).toContain('账号已切换')
        expect(forkSpy).not.toHaveBeenCalled()
        if (gate === 'resolveExe' || gate === 'ensureWorker') {
          if (!isDeepseekGate) expect(releaseSpy).toHaveBeenCalled()
        }
        await host.dispose()
      }
    }
  })

  it('keeps a no-op error listener attached after detachListeners so late worker errors never crash host (2657-5)', async () => {
    const { appRoot, stateDir } = createFixtureDirs()
    let child!: MockUtilityChild
    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      forkWorker: () => {
        child = new MockUtilityChild(93001)
        child.postMessage = (msg: unknown) => {
          const req = msg as Record<string, unknown>
          if (req.type === 'ping') {
            queueMicrotask(() => child.emitWorkerMessage({ type: 'pong', id: req.id, pid: child.pid, uptimeMs: 1, activeSessions: 0 }))
          } else if (req.type === 'shutdown') {
            child.emitWorkerMessage({ type: 'shutdown-ack', id: req.id })
            child.emit('exit', 0)
          }
        }
        queueMicrotask(() => child.emitReady())
        return child
      },
    })

    await host.ping()
    await host.quiesce()
    expect(() => {
      child.emit('error', 'late-pipe-error', 'unknown', 'pipe closed after shutdown')
    }).not.toThrow()
    await host.dispose()
  })

  it('resolves symlink executables safely, allows npm hardlink executables, and rejects directories, .cmd, and dangling links (2657-8)', async () => {
    const dir = makeTempDir('codexhost-exe-resolve-')
    const realBinDir = path.join(dir, 'real-share', 'versions')
    const linkBinDir = path.join(dir, 'local-bin')
    fs.mkdirSync(realBinDir, { recursive: true })
    fs.mkdirSync(linkBinDir, { recursive: true })

    const realExe = path.join(realBinDir, process.platform === 'win32' ? 'claude-real.exe' : 'claude-real')
    fs.writeFileSync(realExe, 'binary-stub', 'utf8')

    // Directory cannot pass as executable
    await expect(resolveCodexhostEngineExecutable('claude', {
      platform: process.platform,
      resolveClaudeCommand: async () => ({ executable: realBinDir, argv: [] }),
    })).rejects.toMatchObject({ code: 'executableInvalid' })

    // Package managers / @anthropic-ai/claude-code install.cjs link optional native binaries via hardlink (nlink === 2): must succeed
    const hardlinkExe = path.join(linkBinDir, process.platform === 'win32' ? 'claude-hard.exe' : 'claude-hard')
    fs.linkSync(realExe, hardlinkExe)
    const resolvedHardlink = await resolveCodexhostEngineExecutable('claude', {
      platform: process.platform,
      resolveClaudeCommand: async () => ({ executable: hardlinkExe, argv: [] }),
    })
    expect(resolvedHardlink.command).toBe(fs.realpathSync.native(hardlinkExe))

    // Windows batch extensions must be rejected
    const cmdFile = path.join(realBinDir, 'evil.cmd')
    fs.writeFileSync(cmdFile, '@echo off\n', 'utf8')
    await expect(resolveCodexhostEngineExecutable('claude', {
      platform: 'win32',
      resolveClaudeCommand: async () => ({ executable: cmdFile, argv: [] }),
    })).rejects.toMatchObject({ code: 'executableInvalid' })

    // Symlink resolution assertions (skipped on unprivileged Windows hosts lacking SeCreateSymbolicLinkPrivilege)
    const validLink = path.join(linkBinDir, process.platform === 'win32' ? 'claude.exe' : 'claude')
    let canSymlink = true
    try {
      fs.symlinkSync(realExe, validLink)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        canSymlink = false
      } else {
        throw error
      }
    }

    if (canSymlink) {
      const resolvedValid = await resolveCodexhostEngineExecutable('claude', {
        platform: process.platform,
        resolveClaudeCommand: async () => ({ executable: validLink, argv: [] }),
      })
      expect(resolvedValid.command).toBe(fs.realpathSync.native(realExe))

      const danglingLink = path.join(linkBinDir, 'dangling-claude')
      fs.symlinkSync(path.join(realBinDir, 'does-not-exist'), danglingLink)
      await expect(resolveCodexhostEngineExecutable('claude', {
        platform: process.platform,
        resolveClaudeCommand: async () => ({ executable: danglingLink, argv: [] }),
      })).rejects.toMatchObject({ code: 'executableInvalid' })

      const dirLink = path.join(linkBinDir, 'dir-link')
      fs.symlinkSync(realBinDir, dirLink, process.platform === 'win32' ? 'junction' : undefined)
      await expect(resolveCodexhostEngineExecutable('claude', {
        platform: process.platform,
        resolveClaudeCommand: async () => ({ executable: dirLink, argv: [] }),
      })).rejects.toMatchObject({ code: 'executableInvalid' })

      if (process.platform === 'win32') {
        const cmdLink = path.join(linkBinDir, 'to-cmd.exe')
        fs.symlinkSync(cmdFile, cmdLink)
        await expect(resolveCodexhostEngineExecutable('claude', {
          platform: 'win32',
          resolveClaudeCommand: async () => ({ executable: cmdLink, argv: [] }),
        })).rejects.toMatchObject({ code: 'executableInvalid' })
      }
    }
  })

  it('resolves validated Windows CLAUDE_CODE_GIT_BASH_PATH without widening worker PATH (2657-10)', () => {
    // Non-win32 returns undefined
    expect(resolveWindowsGitBashPath({ PATH: 'C:\\Git\\cmd' }, 'linux')).toBeUndefined()

    // Strict path.win32.isAbsolute check rejects POSIX paths even when target platform is win32
    expect(resolveWindowsGitBashPath({
      CLAUDE_CODE_GIT_BASH_PATH: '/usr/bin/bash.exe',
      PATH: '/usr/bin',
    }, 'win32')).toBeUndefined()

    // Worker environment always keeps minimal Windows PATH regardless of host platform
    const minimalWinEnv = buildCodexhostWorkerEnvironment({
      stateDir: 'C:\\codexhost-mock-state',
      platform: 'win32',
      baseEnv: {
        SystemRoot: 'C:\\Windows',
        PATH: 'C:\\NonExistentGit\\cmd',
      },
    })
    expect(minimalWinEnv.PATH).toBe('C:\\Windows\\System32;C:\\Windows')
    expect(minimalWinEnv.CLAUDE_CODE_GIT_BASH_PATH).toBeUndefined()

    // Invalid Windows candidate shapes (non-bash.exe, .cmd wrapper, missing path) return undefined on all platforms
    expect(resolveWindowsGitBashPath({
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Invalid\\not-bash.exe',
    }, 'win32')).toBeUndefined()
    expect(resolveWindowsGitBashPath({
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\InvalidCmd\\bash.exe.cmd',
    }, 'win32')).toBeUndefined()
    expect(resolveWindowsGitBashPath({
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Missing\\bash.exe',
    }, 'win32')).toBeUndefined()

    if (process.platform === 'win32') {
      const dir = makeTempDir('codexhost-git-bash-')
      const customGitCmd = path.join(dir, 'CustomDriveGit', 'cmd')
      const customGitBin = path.join(dir, 'CustomDriveGit', 'bin')
      const customBash = path.join(customGitBin, 'bash.exe')
      const wslTrapDir = path.join(dir, 'FakeSystem32')
      const wslTrapBash = path.join(wslTrapDir, 'bash.exe')
      fs.mkdirSync(customGitCmd, { recursive: true })
      fs.mkdirSync(customGitBin, { recursive: true })
      fs.mkdirSync(wslTrapDir, { recursive: true })
      fs.writeFileSync(path.join(customGitCmd, 'git.exe'), 'git-stub', 'utf8')
      fs.writeFileSync(customBash, 'bash-stub', 'utf8')
      fs.writeFileSync(wslTrapBash, 'wsl-trap', 'utf8')

      // Discovers non-default Git\bin\bash.exe via git.exe in PATH while keeping worker PATH minimal
      const env = buildCodexhostWorkerEnvironment({
        stateDir: path.join(dir, 'state'),
        platform: 'win32',
        baseEnv: {
          SystemRoot: 'C:\\Windows',
          PATH: `${wslTrapDir};${customGitCmd}`,
        },
      })
      expect(env.PATH).toBe('C:\\Windows\\System32;C:\\Windows')
      expect(env.CLAUDE_CODE_GIT_BASH_PATH?.toLowerCase()).toBe(fs.realpathSync.native(customBash).toLowerCase())

      // Explicit valid CLAUDE_CODE_GIT_BASH_PATH wins; invalid real-disk candidates still fail
      const explicitBash = path.join(dir, 'ExplicitGit', 'usr', 'bin', 'bash.exe')
      fs.mkdirSync(path.dirname(explicitBash), { recursive: true })
      fs.writeFileSync(explicitBash, 'explicit-bash', 'utf8')
      expect(resolveWindowsGitBashPath({
        CLAUDE_CODE_GIT_BASH_PATH: explicitBash,
        PATH: customGitCmd,
      }, 'win32')?.toLowerCase()).toBe(fs.realpathSync.native(explicitBash).toLowerCase())

      const nonBashExe = path.join(dir, 'Invalid', 'not-bash.exe')
      fs.mkdirSync(path.dirname(nonBashExe), { recursive: true })
      fs.writeFileSync(nonBashExe, 'not-bash', 'utf8')
      expect(resolveWindowsGitBashPath({
        CLAUDE_CODE_GIT_BASH_PATH: nonBashExe,
      }, 'win32')).toBeUndefined()

      const cmdBash = path.join(dir, 'InvalidCmd', 'bash.exe.cmd')
      fs.mkdirSync(path.dirname(cmdBash), { recursive: true })
      fs.writeFileSync(cmdBash, '@echo off\n', 'utf8')
      expect(resolveWindowsGitBashPath({
        CLAUDE_CODE_GIT_BASH_PATH: cmdBash,
      }, 'win32')).toBeUndefined()

      expect(resolveWindowsGitBashPath({
        CLAUDE_CODE_GIT_BASH_PATH: path.join(dir, 'Missing', 'bash.exe'),
      }, 'win32')).toBeUndefined()

      // LocalAppData\Programs\Git fallback works too
      const localAppData = path.join(dir, 'LocalApp')
      const userBash = path.join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'bash.exe')
      fs.mkdirSync(path.dirname(userBash), { recursive: true })
      fs.writeFileSync(userBash, 'user-bash', 'utf8')
      expect(resolveWindowsGitBashPath({
        LocalAppData: localAppData,
      }, 'win32')?.toLowerCase()).toBe(fs.realpathSync.native(userBash).toLowerCase())
    }
  })

  it('sanitizes reasoning channel, callId, questionRequest/respondQuestion, usage without zero-fill, and enforces allowedAttachmentDir containment (2681)', async () => {
    const appRoot = makeTempDir('codexhost-2681-app-')
    const stateDir = makeTempDir('codexhost-2681-state-')
    const workDir = makeTempDir('codexhost-2681-ws-')
    const attachDir = makeTempDir('codexhost-2681-att-')
    const outsideDir = makeTempDir('codexhost-2681-out-')
    fs.mkdirSync(path.join(appRoot, 'dist-codexhost'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'dist-codexhost', 'worker.cjs'), '// stub\n', 'utf8')
    const validImg = path.join(attachDir, 'shot.png')
    const escapedFile = path.join(outsideDir, 'secret.txt')
    fs.writeFileSync(validImg, 'png-bytes', 'utf8')
    fs.writeFileSync(escapedFile, 'nope', 'utf8')

    const fakeClaude = path.join(appRoot, 'fake-claude.exe')
    fs.writeFileSync(fakeClaude, 'stub', 'utf8')

    const events: CodexhostHostEvent[] = []
    let currentChild: MockUtilityChild | null = null

    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      resolveClaudeCommand: async () => ({
        executable: fakeClaude,
        argv: [],
      }),
      forkWorker: () => {
        const child = new MockUtilityChild(52681)
        currentChild = child
        const originalPost = child.postMessage.bind(child)
        child.postMessage = (msg: unknown) => {
          originalPost(msg)
          const req = msg as Record<string, unknown>
          if (req.type === 'open' || req.type === 'resume') {
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'done',
              requestId: req.id,
              command: req.type,
              sessionId: req.sessionId,
              result: {
                sessionId: req.sessionId,
                engine: req.engine,
                profile: req.profile ?? 'default',
                sessionScope: req.sessionScope,
                vendorSessionId: 'native-dsh-1',
                effectiveModel: 'xingmang-gateway/deepseek-chat',
                effectivePermissionModeId: req.permissionMode,
              },
            }))
          } else if (req.type === 'send') {
            queueMicrotask(() => {
              child.emitWorkerMessage({
                type: 'textDelta',
                sessionId: req.sessionId,
                requestId: req.id,
                turnId: 'turn-1',
                channel: 'reasoning',
                delta: 'thinking step',
              })
              child.emitWorkerMessage({
                type: 'approvalRequest',
                approvalId: 'apr-2681',
                sessionId: req.sessionId,
                requestId: req.id,
                toolName: 'edit',
                callId: 'call-1-sk-secret999',
                arguments: { file_path: 'a.txt' },
                summary: 'Edit a.txt',
                source: 'adapter',
              })
              child.emitWorkerMessage({
                type: 'questionRequest',
                questionId: 'q-2681',
                sessionId: req.sessionId,
                requestId: req.id,
                turnId: 'turn-1',
                title: '选择方案',
                questions: [
                  {
                    id: 'q1',
                    type: 'choice',
                    prompt: 'Choose one',
                    options: [{ value: 'A', label: 'Plan A' }],
                    multiple: false,
                    allowOther: false,
                    optional: false,
                  },
                ],
              })
              // Invalid/empty usage events must be dropped, never filled with 0
              child.emitWorkerMessage({
                type: 'usage',
                sessionId: req.sessionId,
                requestId: req.id,
                turnId: 'turn-1',
                usage: {},
              })
              child.emitWorkerMessage({
                type: 'usage',
                sessionId: req.sessionId,
                requestId: req.id,
                turnId: 'turn-1',
                usage: { inputTokens: Number.NaN, outputTokens: 5 },
              })
              child.emitWorkerMessage({
                type: 'usage',
                sessionId: req.sessionId,
                requestId: req.id,
                turnId: 'turn-1',
                usage: { inputTokens: -1 },
              })
              child.emitWorkerMessage({
                type: 'usage',
                sessionId: req.sessionId,
                requestId: req.id,
                turnId: 'turn-1',
                usage: { inputTokens: 120, outputTokens: 45 },
              })
              child.emitWorkerMessage({
                type: 'done',
                requestId: req.id,
                command: 'send',
                sessionId: req.sessionId,
                result: {
                  sessionId: req.sessionId,
                  turnId: 'turn-1',
                  text: 'done',
                  usage: { inputTokens: 120, outputTokens: 45 },
                },
              })
            })
          } else if (req.type === 'respondQuestion') {
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'done',
              requestId: req.id,
              command: 'respondQuestion',
              result: { questionId: req.questionId, cancelled: req.cancelled === true },
            }))
          } else if (req.type === 'close') {
            queueMicrotask(() => {
              child.emitWorkerMessage({
                type: 'done',
                requestId: req.id,
                command: 'close',
                ...(req.sessionId ? { sessionId: req.sessionId } : {}),
              })
              if (!req.sessionId) child.emit('exit', 0)
            })
          }
        }
        queueMicrotask(() => child.emitWorkerMessage({ type: 'ready', pid: child.pid }))
        return child
      },
      platform: 'win32',
    })

    const unsub = host.subscribe((ev) => { events.push(ev) })
    try {
      await expect(host.open({
        sessionId: 'bad-rel-att',
        engine: 'claude',
        cwd: workDir,
        allowedAttachmentDir: 'relative/attachments',
      })).rejects.toMatchObject({ code: 'pathUnsafe' })

      const opened = await host.open({
        sessionId: 'sess-2681-host',
        engine: 'claude',
        cwd: workDir,
        sessionScope: 'home',
        permissionMode: 'read-only',
        apiKey: 'sk-secret999',
        allowedAttachmentDir: attachDir,
      })
      expect(opened.vendorSessionId).toBe('native-dsh-1')

      // Escaping attachment rejected on host side before posting worker command
      await expect(host.send({
        sessionId: 'sess-2681-host',
        text: 'escape',
        attachments: [{ type: 'file', path: escapedFile, mimeType: 'text/plain' }],
      })).rejects.toMatchObject({ code: 'pathUnsafe' })

      // Unknown session attachment dir rejected on host side
      await expect(host.send({
        sessionId: 'sess-no-dir',
        text: 'escape',
        attachments: [{ type: 'image', path: validImg, mimeType: 'image/png' }],
      })).rejects.toMatchObject({ code: 'pathUnsafe' })

      const sent = await host.send({
        sessionId: 'sess-2681-host',
        text: 'ok',
        attachments: [{ type: 'image', path: validImg, mimeType: 'image/png', name: 'shot.png' }],
        model: 'deepseek-chat',
        thinkingOptionId: 'high',
        permissionMode: 'workspace-write',
      })
      expect(sent.usage).toEqual({ inputTokens: 120, outputTokens: 45 })

      const qRes = await host.respondQuestion({
        questionId: 'q-2681',
        answers: { q1: ['A'] },
      })
      expect(qRes).toEqual({ questionId: 'q-2681', cancelled: false })

      const deltaEv = events.find((e) => e.type === 'textDelta')
      expect(deltaEv).toMatchObject({ type: 'textDelta', channel: 'reasoning', delta: 'thinking step' })
      const apprEv = events.find((e) => e.type === 'approvalRequest')
      expect(apprEv?.type === 'approvalRequest' && apprEv.callId).toBeTruthy()
      expect(apprEv?.type === 'approvalRequest' && apprEv.callId?.includes('sk-secret999')).toBe(false)
      const qEv = events.find((e) => e.type === 'questionRequest')
      expect(qEv).toMatchObject({ type: 'questionRequest', questionId: 'q-2681', title: '选择方案' })
      const usageEvents = events.filter((e) => e.type === 'usage')
      expect(usageEvents).toHaveLength(1)
      expect(usageEvents[0]).toMatchObject({ type: 'usage', usage: { inputTokens: 120, outputTokens: 45 } })

      await host.close('sess-2681-host')
      // Closing removes session attachment dir mapping
      await expect(host.send({
        sessionId: 'sess-2681-host',
        text: 'after-close',
        attachments: [{ type: 'image', path: validImg, mimeType: 'image/png' }],
      })).rejects.toMatchObject({ code: 'pathUnsafe' })
    } finally {
      unsub()
      await host.dispose().catch(() => undefined)
      void currentChild
    }
  })

  it('2681-15/16/17 & Small-2: forwards sessionClosed/interactionClosed, releases session resources, passes thinkingOptionId=null, and enforces forceTerminateSession', async () => {
    const { appRoot, stateDir, workDir } = createFixtureDirs()
    const attachDir = path.join(workDir, 'att-session')
    fs.mkdirSync(attachDir, { recursive: true })
    const validImg = path.join(attachDir, 'a.png')
    fs.writeFileSync(validImg, 'png-bytes', 'utf8')
    const fakeNode = path.join(workDir, 'fake-node.exe')
    const fakeDsh = path.join(workDir, 'fake-dsh.mjs')
    fs.writeFileSync(fakeNode, 'stub', 'utf8')
    fs.writeFileSync(fakeDsh, '// stub\n', 'utf8')

    let childRef: MockUtilityChild | null = null
    let killBehavior: 'succeed' | 'throw' | 'still-alive' = 'succeed'
    let inspectAlive = true
    const killCalls: number[] = []
    const events: CodexhostHostEvent[] = []

    const host = createCodexhostHost({
      appRoot,
      stateDir,
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      inspectProcessIdentity: async (pid) => ({
        pid,
        exists: inspectAlive,
        startTimeId: '1000',
        commandLine: pid === 91001 ? 'dsh.exe --session s1' : 'other.exe',
      }),
      killTrackedChild: async (entry) => {
        killCalls.push(entry.pid)
        if (killBehavior === 'throw') {
          throw new Error('kill blocked')
        }
        if (killBehavior === 'succeed') {
          inspectAlive = false
        }
      },
      forkWorker: () => {
        const child = new MockUtilityChild(90001)
        childRef = child
        child.postMessage = (msg: unknown) => {
          child.sentMessages.push(msg)
          const req = msg as Record<string, unknown>
          if (req.type === 'open') {
            queueMicrotask(() => {
              child.emitWorkerMessage({
                type: 'childProcess',
                phase: 'spawned',
                pid: 91001,
                engine: 'deepseek',
                detached: true,
                command: 'dsh.exe',
                startedAtMs: 1_000,
                sessionId: req.sessionId,
              })
              child.emitWorkerMessage({
                type: 'done',
                requestId: req.id,
                command: 'open',
                sessionId: req.sessionId,
                result: { sessionId: req.sessionId, engine: 'deepseek', profile: 'default' },
              })
            })
          } else if (req.type === 'send') {
            queueMicrotask(() => child.emitWorkerMessage({
              type: 'done',
              requestId: req.id,
              command: 'send',
              sessionId: req.sessionId,
              result: { sessionId: req.sessionId, turnId: 't-1', text: 'ok' },
            }))
          }
        }
        queueMicrotask(() => child.emitReady())
        return child
      },
      platform: 'win32',
    })

    const unsub = host.subscribe((ev) => { events.push(ev) })
    try {
      await host.open({
        sessionId: 'sess-host-r3',
        engine: 'deepseek',
        cwd: workDir,
        sessionScope: 'home',
        permissionMode: 'read-only',
        allowedAttachmentDir: attachDir,
        harnessLaunch: { nodeExecutable: fakeNode, entrypoint: fakeDsh },
      })

      // Small-2: null thinkingOptionId is preserved in wire message rather than dropped
      await host.send({
        sessionId: 'sess-host-r3',
        text: 'reset effort',
        thinkingOptionId: null,
      })
      const sendMsg = childRef!.sentMessages.find((m) => (m as { type?: string }).type === 'send') as Record<string, unknown>
      expect(sendMsg.thinkingOptionId).toBeNull()

      // 2681-16: interactionClosed forwarded with sanitized reason
      childRef!.emitWorkerMessage({
        type: 'interactionClosed',
        sessionId: 'sess-host-r3',
        interactionId: 'int-1',
        kind: 'approval',
        approvalId: 'apr-1',
        reason: 'expired by runtime',
      })
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'interactionClosed' && e.approvalId === 'apr-1')).toBe(true)
      })

      // 2681-17: forceTerminateSession rejects when kill throws or process still exists, succeeds when gone
      killBehavior = 'throw'
      await expect(host.forceTerminateSession('sess-host-r3')).rejects.toThrow()
      killBehavior = 'still-alive'
      inspectAlive = true
      await expect(host.forceTerminateSession('sess-host-r3')).rejects.toThrow()
      killBehavior = 'succeed'
      await host.forceTerminateSession('sess-host-r3')
      expect(killCalls).toContain(91001)

      // 2681-15: sessionClosed evicts activeSessions & sessionAttachmentDirs
      await host.open({
        sessionId: 'sess-host-closed',
        engine: 'deepseek',
        cwd: workDir,
        sessionScope: 'home',
        permissionMode: 'read-only',
        allowedAttachmentDir: attachDir,
        harnessLaunch: { nodeExecutable: fakeNode, entrypoint: fakeDsh },
      })
      expect(host.getState().activeSessions).toContain('sess-host-closed')
      childRef!.emitWorkerMessage({
        type: 'sessionClosed',
        sessionId: 'sess-host-closed',
        reason: 'faulted',
        code: 'processExited',
        message: 'DSH crashed cleanly',
      })
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'sessionClosed' && e.sessionId === 'sess-host-closed')).toBe(true)
      })
      await vi.waitFor(() => {
        expect(host.getState().activeSessions).not.toContain('sess-host-closed')
      })
      await expect(host.send({
        sessionId: 'sess-host-closed',
        text: 'after sessionClosed',
        attachments: [{ type: 'image', path: validImg, mimeType: 'image/png' }],
      })).rejects.toMatchObject({ code: 'pathUnsafe' })
    } finally {
      unsub()
      await host.dispose().catch(() => undefined)
    }
  })

  it('2681-23: forceTerminateSession distinguishes unknown/timeout from confirmed exit, retries once, preserves tracking on failure, and checks Darwin ps exits', async () => {
    const { interpretDarwinPsOutput } = await import('./codexhost-host')

    // Darwin ps interpretation: only clean exit (null error or exit code 1 with empty stderr) means process does not exist;
    // timeout (killed/signal), spawn errors, or stderr must return null (unknown).
    expect(interpretDarwinPsOutput(1234, null, '', '')).toEqual({ pid: 1234, exists: false })
    expect(interpretDarwinPsOutput(1234, { code: 1, killed: false, signal: null }, '', '')).toEqual({ pid: 1234, exists: false })
    expect(interpretDarwinPsOutput(1234, { code: null, killed: true, signal: 'SIGTERM' }, '', '')).toBeNull()
    expect(interpretDarwinPsOutput(1234, { code: 'ENOENT' }, '', '')).toBeNull()
    expect(interpretDarwinPsOutput(1234, { code: 2 }, '', 'ps: invalid')).toBeNull()

    const { appRoot, stateDir, workDir } = createFixtureDirs()
    const attachDir = path.join(workDir, 'att-session-2681-23')
    fs.mkdirSync(attachDir, { recursive: true })
    const fakeNode = path.join(workDir, 'fake-node.exe')
    const fakeDsh = path.join(workDir, 'fake-dsh.mjs')
    fs.writeFileSync(fakeNode, 'stub', 'utf8')
    fs.writeFileSync(fakeDsh, '// stub\n', 'utf8')

    const startedAtMs = Date.now()
    let mode: 'empty' | 'timeout' | 'retry-then-hit' | 'confirmed-gone' = 'empty'
    let inspectCalls = 0
    const killedPids: number[] = []

    const host = createCodexhostHost({
      appRoot,
      stateDir,
      platform: 'win32',
      windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
      inspectProcessIdentity: async (pid) => {
        inspectCalls += 1
        if (mode === 'empty') return null
        if (mode === 'timeout') throw new Error('ps inspect timeout')
        if (mode === 'retry-then-hit') {
          if (inspectCalls === 1) return null
          return { pid, exists: true, startTimeId: String(startedAtMs), commandLine: 'dsh.exe --session s2' }
        }
        return { pid, exists: false }
      },
      killTrackedChild: async (entry) => {
        killedPids.push(entry.pid)
        mode = 'confirmed-gone'
      },
      forkWorker: () => {
        const child = new MockUtilityChild(90002)
        child.postMessage = (msg: unknown) => {
          child.sentMessages.push(msg)
          const req = msg as { type: string; id: string; sessionId?: string }
          if (req.type === 'open') {
            queueMicrotask(() => {
              child.emitWorkerMessage({
                type: 'childProcess',
                phase: 'spawned',
                pid: 92001,
                engine: 'deepseek',
                detached: true,
                command: 'dsh.exe',
                startedAtMs,
                sessionId: req.sessionId,
              })
              child.emitWorkerMessage({
                type: 'done',
                requestId: req.id,
                command: 'open',
                sessionId: req.sessionId,
                result: { sessionId: req.sessionId, engine: 'deepseek', profile: 'default' },
              })
            })
          }
        }
        queueMicrotask(() => child.emitReady())
        return child
      },
    })

    try {
      await host.open({
        sessionId: 'sess-2681-23',
        engine: 'deepseek',
        cwd: workDir,
        sessionScope: 'home',
        permissionMode: 'read-only',
        allowedAttachmentDir: attachDir,
        harnessLaunch: { nodeExecutable: fakeNode, entrypoint: fakeDsh },
      })

      // 1. Query returns empty (null) -> retries once, still null -> throws AND preserves record
      mode = 'empty'
      inspectCalls = 0
      await expect(host.forceTerminateSession('sess-2681-23')).rejects.toThrow()
      expect(inspectCalls).toBe(2)
      expect(killedPids).toHaveLength(0)

      // 2. Query times out / throws -> retries once, still null -> throws AND preserves record
      mode = 'timeout'
      inspectCalls = 0
      await expect(host.forceTerminateSession('sess-2681-23')).rejects.toThrow()
      expect(inspectCalls).toBe(2)
      expect(killedPids).toHaveLength(0)

      // 3. Record was preserved -> next call fails first inspect, hits on retry, kills child & confirms gone
      mode = 'retry-then-hit'
      inspectCalls = 0
      await host.forceTerminateSession('sess-2681-23')
      expect(killedPids).toEqual([92001])

      // Record is now cleaned up; subsequent call finds nothing to kill and resolves cleanly
      inspectCalls = 0
      await host.forceTerminateSession('sess-2681-23')
      expect(inspectCalls).toBe(0)
    } finally {
      await host.dispose().catch(() => undefined)
    }
  })
})
