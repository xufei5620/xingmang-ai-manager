import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveClaudeVersionCapabilities, parseClaudeVersionOutput } from './settings-config'
import {
  CLAUDE_STREAM_MAX_LINE_BYTES,
  ClaudeControlRequestError,
  buildClaudeStreamArgs,
  spawnClaudeStreamClient,
  type ClaudeStreamClient,
} from './stream-client'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-claude-stream-test-'))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await Promise.resolve(fn()).catch(() => undefined)
  }
})

describe('claude stream-client', () => {
  it('builds exact stream-json probe and session arguments respecting version gates', () => {
    const oldCaps = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.0.50 (Claude Code)'))
    const fullCaps = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.1.257 (Claude Code)'))

    const probeArgsOld = buildClaudeStreamArgs({
      settingsPath: '/tmp/probe-settings.json',
      probeMode: true,
      wirePermissionMode: 'default',
      capabilities: oldCaps,
    })
    expect(probeArgsOld).toContain('-p')
    expect(probeArgsOld).toContain('--input-format')
    expect(probeArgsOld).toContain('stream-json')
    expect(probeArgsOld).toContain('--permission-prompt-tool')
    expect(probeArgsOld).toContain('stdio')
    expect(probeArgsOld).toContain('--strict-mcp-config')
    expect(probeArgsOld).toContain('--setting-sources=')
    expect(probeArgsOld).not.toContain('--no-session-persistence')

    const probeArgsNew = buildClaudeStreamArgs({
      settingsPath: '/tmp/probe-settings.json',
      probeMode: true,
      wirePermissionMode: 'default',
      capabilities: fullCaps,
    })
    expect(probeArgsNew).toContain('--no-session-persistence')
    expect(probeArgsNew).toContain('--strict-mcp-config')
    expect(probeArgsNew).toContain('--setting-sources=')

    const sessionArgs = buildClaudeStreamArgs({
      settingsPath: '/tmp/session-settings.json',
      sessionId: 'sess-123',
      modelId: 'claude-sonnet-4-6',
      wirePermissionMode: 'acceptEdits',
      allowDangerouslySkipPermissions: true,
      effort: 'high',
      capabilities: fullCaps,
    })
    expect(sessionArgs).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
      '--replay-user-messages',
      '--settings',
      '/tmp/session-settings.json',
      '--setting-sources=',
      '--strict-mcp-config',
      '--session-id',
      'sess-123',
      '--model',
      'claude-sonnet-4-6',
      '--permission-mode',
      'acceptEdits',
      '--allow-dangerously-skip-permissions',
      '--effort',
      'high',
      '--thinking-display',
      'summarized',
    ])
  })

  it('recovers from >8MB stdout line overflow, decodes split UTF-8 chunks, caps & redacts stderr, and routes control/cancel messages', async () => {
    expect(CLAUDE_STREAM_MAX_LINE_BYTES).toBe(8 * 1024 * 1024)

    const dir = makeTempDir()
    const secret = 'sk-ant-stderr-leak-888888'
    const scriptPath = path.join(dir, 'stream-test-cli.cjs')
    fs.writeFileSync(
      scriptPath,
      String.raw`
const readline = require('node:readline');
process.stderr.write('ERROR detail with ${secret}\n' + 'z'.repeat(40000) + '\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === 'control_request') {
    const req = f.request || {};
    if (req.subtype === 'fail_me') {
      process.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'error', request_id: f.request_id, error: 'Failed with ${secret}', error_code: 'BAD_CTL' },
      }) + '\n');
      return;
    }
    if (req.subtype === 'emit_stream') {
      process.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: f.request_id, response: { started: true } },
      }) + '\n');
      const msg = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '中文流式分片验证成功' }] } }) + '\n';
      const buf = Buffer.from(msg, 'utf8');
      process.stdout.write(buf.subarray(0, 81));
      setTimeout(() => {
        process.stdout.write(buf.subarray(81));
        const huge = '{"type":"noise","pad":"' + 'a'.repeat(8 * 1024 * 1024 + 512) + '"}\n';
        process.stdout.write(huge);
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'after-overflow' }) + '\n');
      }, 15);
      return;
    }
    if (req.subtype === 'initialize') {
      process.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: f.request_id, response: { current_permission_mode: 'default' } },
      }) + '\n');
      process.stdout.write(JSON.stringify({
        type: 'control_request',
        request_id: 'inbound_1',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu_1', input: { command: 'ls' } },
      }) + '\n');
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          type: 'control_cancel_request',
          request_id: 'inbound_1',
        }) + '\n');
      }, 30);
      return;
    }
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: f.request_id, response: { echoedSubtype: req.subtype } },
    }) + '\n');
  }
});
`,
      'utf8',
    )

    const frames: Record<string, unknown>[] = []
    const overflowSizes: number[] = []
    const cancelledIds: string[] = []
    let inboundSignalAborted = false

    const client: ClaudeStreamClient = await spawnClaudeStreamClient({
      resolvedCommand: { executable: process.execPath, baseArgv: [scriptPath] },
      args: ['--dummy'],
      env: { ...process.env },
      extraSecrets: [secret],
      callbacks: {
        onFrame: (frame) => frames.push(frame),
        onLineOverflow: (bytes) => overflowSizes.push(bytes),
        onInboundControlRequest: (req) => {
          req.signal.addEventListener('abort', () => {
            inboundSignalAborted = true
          })
        },
        onInboundControlCancel: (id) => cancelledIds.push(id),
      },
    })
    cleanups.push(() => client.forceKill())

    const initResp = await client.initialize()
    expect(initResp).toEqual({ current_permission_mode: 'default' })

    const listResp = await client.listModels()
    expect(listResp).toEqual({ echoedSubtype: 'list_models' })
    const ctxResp = await client.getContextUsage('summary')
    expect(ctxResp).toEqual({ echoedSubtype: 'get_context_usage' })
    const permResp = await client.setPermissionMode('acceptEdits')
    expect(permResp).toEqual({ echoedSubtype: 'set_permission_mode' })
    const flagResp = await client.applyFlagSettings({ effortLevel: 'high' })
    expect(flagResp).toEqual({ echoedSubtype: 'apply_flag_settings' })
    const stopTaskResp = await client.stopTask('bg-task-123')
    expect(stopTaskResp).toEqual({ echoedSubtype: 'stop_task' })

    await expect(client.sendControlRequest('fail_me')).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ClaudeControlRequestError &&
        err.errorCode === 'BAD_CTL' &&
        !err.message.includes(secret)
      )
    })

    await vi.waitFor(() => {
      expect(cancelledIds).toContain('inbound_1')
      expect(inboundSignalAborted).toBe(true)
    }, { timeout: 3_000 })

    const streamAck = await client.sendControlRequest('emit_stream')
    expect(streamAck).toEqual({ started: true })

    await vi.waitFor(() => {
      expect(overflowSizes.length).toBeGreaterThanOrEqual(1)
      expect(frames.some((f) => f.type === 'result' && f.result === 'after-overflow')).toBe(true)
    }, { timeout: 5_000 })

    const assistantFrame = frames.find((f) => f.type === 'assistant') as
      | { message?: { content?: Array<{ text?: string }> } }
      | undefined
    expect(assistantFrame?.message?.content?.[0]?.text).toBe('中文流式分片验证成功')

    expect(await client.sendControlResponseSuccess('inbound_1', { behavior: 'allow' })).toBe(false)

    const stderrTail = client.getStderrTail()
    expect(Buffer.byteLength(stderrTail, 'utf8')).toBeLessThanOrEqual(32 * 1024)
    expect(stderrTail).not.toContain(secret)

    await client.close(100)
    expect(client.isClosed()).toBe(true)
  })

  it('forceKill terminates unresponsive child cleanly via Windows taskkill seam and converges idempotently', async () => {
    const dir = makeTempDir()
    const scriptPath = path.join(dir, 'ignore-eof.cjs')
    fs.writeFileSync(
      scriptPath,
      String.raw`
setInterval(() => {}, 1000);
process.stdin.resume();
`,
      'utf8',
    )

    const taskkillCalls: number[] = []
    const client = await spawnClaudeStreamClient({
      resolvedCommand: { executable: process.execPath, baseArgv: [scriptPath] },
      args: [],
      env: { ...process.env },
      platform: 'win32',
      gracefulExitTimeoutMs: 50,
      forceKillTimeoutMs: 500,
      execTaskkill: async (pid) => {
        taskkillCalls.push(pid)
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // ignore if already exited
        }
      },
    })
    cleanups.push(() => client.forceKill())

    await Promise.all([client.forceKill(), client.forceKill()])
    expect(taskkillCalls).toHaveLength(1)
    expect(client.isRunning()).toBe(false)
    expect(client.hasExited()).toBe(true)
  })

  it('rejects forceKill and close when child process stays alive after kill timeout, and clears cached promise for retry', async () => {
    const fakeChild = new EventEmitter() as EventEmitter & {
      pid: number
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
      kill: () => boolean
    }
    fakeChild.pid = 424242
    fakeChild.stdin = new PassThrough()
    fakeChild.stdout = new PassThrough()
    fakeChild.stderr = new PassThrough()
    fakeChild.kill = () => false

    let taskkillAttempt = 0
    const client = await spawnClaudeStreamClient({
      resolvedCommand: { executable: process.execPath, baseArgv: ['unused.cjs'] },
      args: ['--dummy'],
      env: {},
      platform: 'win32',
      gracefulExitTimeoutMs: 30,
      forceKillTimeoutMs: 50,
      spawnProcess: () => fakeChild as unknown as import('node:child_process').ChildProcess,
      execTaskkill: async () => {
        taskkillAttempt += 1
        if (taskkillAttempt >= 3) {
          queueMicrotask(() => fakeChild.emit('close', 0, null))
        }
      },
    })

    await expect(client.forceKill()).rejects.toThrow(/did not exit/i)
    expect(client.hasExited()).toBe(false)
    expect(taskkillAttempt).toBe(1)

    await expect(client.close(20)).rejects.toThrow(/did not exit/i)
    expect(client.hasExited()).toBe(false)
    expect(taskkillAttempt).toBe(2)

    await expect(client.forceKill()).resolves.toBeUndefined()
    expect(client.hasExited()).toBe(true)
    expect(taskkillAttempt).toBe(3)
  })
})
