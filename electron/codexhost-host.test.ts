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
  resolveCodexhostEngineExecutable,
  resolveCodexhostWorkerBundlePath,
  type CodexhostHostEvent,
  type CodexhostWorkerProcess,
} from './codexhost-host'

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
    expect(openMsg.maxTokens).toBe(8_192)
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
})
