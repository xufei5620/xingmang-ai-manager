import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeChatGuard } from '../guard'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  NativeChatAdapterError,
  type NativeChatGuardEvent,
} from '../types'
import {
  CLAUDE_PERMISSION_BOUNDARIES,
  createClaudeNativeChatAdapter,
} from './adapter'
import {
  startFakeAnthropicRelay,
  writeFakeClaudeCliScript,
  type FakeAnthropicRelayServer,
} from './fake-claude-cli.test-support'

const cleanups: Array<() => Promise<void> | void> = []

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-claude-adapter-test-'))
  const projectFolder = path.join(root, 'workspace')
  const tempRootDir = path.join(root, 'temp-settings')
  const claudeConfigDir = path.join(root, 'claude-config')
  const homeDir = path.join(root, 'home')
  const traceFile = path.join(root, 'trace.jsonl')
  fs.mkdirSync(projectFolder, { recursive: true })
  fs.mkdirSync(homeDir, { recursive: true })
  fs.mkdirSync(claudeConfigDir, { recursive: true })
  const scriptPath = writeFakeClaudeCliScript(root)
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, projectFolder, tempRootDir, claudeConfigDir, homeDir, traceFile, scriptPath }
}

function readTraceEntries(traceFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(traceFile)) return []
  return fs
    .readFileSync(traceFile, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await Promise.resolve(fn()).catch(() => undefined)
  }
})

describe('claude native-chat adapter (offline + guard integration)', () => {
  it('defaults windowsExecutionMode to trusted-only, maps missing CLI to TOOL_NOT_INSTALLED, cleans up resources on startup failures, and probes options/boundaries accurately', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const missingAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-real-test-1' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => {
        const err = new Error('not installed') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      },
    })
    await expect(missingAdapter.readOptions({ projectFolder: sb.projectFolder })).rejects.toSatisfy(
      (e: unknown) => e instanceof NativeChatAdapterError && e.code === 'TOOL_NOT_INSTALLED',
    )

    // Probe failure after resolveCommand + gateway + settings creation must release resolvedCommand and delete temp settings
    let probeReleaseCount = 0
    const probeFailAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-probe-fail' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({
        executable: process.execPath,
        argv: [sb.scriptPath],
        release: async () => {
          probeReleaseCount += 1
        },
      }),
      runVersionCommand: async () => ({
        stdout: '2.1.357 (Claude Code)\n',
        stderr: '',
        exitCode: 0,
      }),
      spawnProcess: () => {
        throw new Error('simulated spawn failure after gateway and settings creation')
      },
    })
    await expect(probeFailAdapter.readOptions({ projectFolder: sb.projectFolder })).rejects.toSatisfy(
      (e: unknown) => e instanceof NativeChatAdapterError && e.code === 'PROVIDER_UNAVAILABLE',
    )
    expect(probeReleaseCount).toBe(1)
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    // Verify default windowsExecutionMode is 'trusted-only' and session startup failure releases resources
    const recordedModes: Array<string | undefined> = []
    let sessionReleaseCount = 0
    const startupFailAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-open-fail' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async (_p, _env, mode) => {
        recordedModes.push(mode)
        return {
          executable: process.execPath,
          argv: [sb.scriptPath],
          release: async () => {
            sessionReleaseCount += 1
          },
        }
      },
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SUPPORTS_AUTO: '1',
      },
    })
    cleanups.push(() => startupFailAdapter.forceTerminate())
    await startupFailAdapter.readOptions({ projectFolder: sb.projectFolder })
    expect(recordedModes).toEqual(['trusted-only'])
    expect(sessionReleaseCount).toBe(1)
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    const openFailAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-open-fail-2' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async (_p, _env, mode) => {
        recordedModes.push(mode)
        return {
          executable: process.execPath,
          argv: [sb.scriptPath],
          release: async () => {
            sessionReleaseCount += 1
          },
        }
      },
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'init-dont-ask',
      },
    })
    await expect(
      openFailAdapter.openOrResumeSession({
        projectFolder: sb.projectFolder,
        permissionMode: 'ask',
      }),
    ).resolves.toMatchObject({ permissionMode: 'full-access' })
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    // Session startup failure after resolveCommand + gateway + settings creation must release and clean temp files
    let openSpawnCount = 0
    let openReleaseCount = 0
    const openSpawnFailAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-open-spawn-fail' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({
        executable: process.execPath,
        argv: [sb.scriptPath],
        release: async () => {
          openReleaseCount += 1
        },
      }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
      },
      spawnProcess: (exe, args, opts) => {
        openSpawnCount += 1
        if (openSpawnCount === 1) {
          return spawn(exe, [...args], opts)
        }
        throw new Error('simulated session spawn failure')
      },
    })
    await expect(
      openSpawnFailAdapter.openOrResumeSession({
        projectFolder: sb.projectFolder,
        permissionMode: 'ask',
      }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof NativeChatAdapterError && e.code === 'PROVIDER_UNAVAILABLE',
    )
    expect(openReleaseCount).toBe(2)
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    // SupportsAutoMode=true and disableAutoMode=false -> exposes 'auto' & 'full-access', never 'dontAsk', contextWindowTokens=null
    const autoAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-real-test-1' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SUPPORTS_AUTO: '1',
        FAKE_CLAUDE_TRACE_FILE: sb.traceFile,
      },
    })
    cleanups.push(() => autoAdapter.forceTerminate())

    const autoOpts = await autoAdapter.readOptions({ projectFolder: sb.projectFolder })
    expect(autoOpts.providerId).toBe('claude')
    expect(autoOpts.permissionModes).toEqual(['ask', 'accept-edits', 'auto', 'full-access'])
    expect(autoOpts.permissionModes).not.toContain('dontAsk')
    expect(autoOpts.defaultPermissionMode).toBe('ask')
    expect(autoOpts.contextWindowTokens).toBeNull()
    expect(autoOpts.models.every((m) => m.contextWindowTokens === null)).toBe(true)
    expect(autoOpts.supportsPlanMode).toBe(true)
    expect(autoOpts.interactionModeSupport).toEqual({
      supported: true,
      modes: ['default', 'plan'],
      defaultMode: 'default',
    })
    expect(autoOpts.permissionBoundaries).toHaveLength(4)
    for (const boundary of autoOpts.permissionBoundaries ?? []) {
      expect(boundary.readScope).toBe('unconstrained-machine')
      expect(boundary.unconstrainedWarning).toBe(DEFAULT_UNCONSTRAINED_READ_WARNING)
    }
    expect(CLAUDE_PERMISSION_BOUNDARIES.every((b) => b.readScope === 'unconstrained-machine')).toBe(true)
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])
    expect(fs.existsSync(path.join(sb.homeDir, '.claude', 'settings.json'))).toBe(false)
    expect(fs.existsSync(path.join(sb.claudeConfigDir, 'settings.json'))).toBe(false)

    // disableAutoMode + disableBypassPermissionsMode -> excludes both 'auto' and 'full-access'
    const lockedAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-real-test-1' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SUPPORTS_AUTO: '1',
        FAKE_CLAUDE_DISABLE_AUTO: '1',
        FAKE_CLAUDE_DISABLE_BYPASS: '1',
      },
    })
    cleanups.push(() => lockedAdapter.forceTerminate())
    const lockedOpts = await lockedAdapter.readOptions({ projectFolder: sb.projectFolder })
    expect(lockedOpts.permissionModes).toEqual(['ask', 'accept-edits'])

    // Unix root (euid=0) without IS_SANDBOX -> strips 'full-access'
    const rootAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-real-test-1' }),
      allowLoopbackUpstream: true,
      platform: 'linux',
      getEffectiveEuid: () => 0,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        PATH: process.env.PATH ?? '/usr/bin',
        HOME: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        IS_SANDBOX: '1',
        FAKE_CLAUDE_SUPPORTS_AUTO: '0',
      },
    })
    cleanups.push(() => rootAdapter.forceTerminate())
    const rootOpts = await rootAdapter.readOptions({ projectFolder: sb.projectFolder })
    expect(rootOpts.permissionModes).toEqual(['ask', 'accept-edits'])
  })

  it('executes full guard session lifecycle: streaming, reasoning, tools, mid-stream message_delta usage merge, context window update, idempotency, resume, and full-chain secret redaction', async () => {
    const sb = makeSandbox()
    const relay: FakeAnthropicRelayServer = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const realApiKey = 'sk-ant-real-secret-999999'
    const loggedRecords: Array<{ level: string; event: string; meta?: Record<string, unknown> }> = []
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: realApiKey }),
      allowLoopbackUpstream: true,
      windowsExecutionMode: 'same-user',
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        ANTHROPIC_API_KEY: 'sk-ant-parent-contamination',
        OPENAI_API_KEY: 'sk-openai-contamination',
        IS_SANDBOX: '1',
        FAKE_CLAUDE_TRACE_FILE: sb.traceFile,
        FAKE_CLAUDE_STREAM_SECRET: realApiKey,
      },
      onLog: (level, event, meta) => loggedRecords.push({ level, event, meta }),
    })

    const guard = createNativeChatGuard(adapter, { userHome: sb.homeDir })
    cleanups.push(async () => {
      await guard.close({ reason: 'shutdown' })
    })

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((e) => events.push(e))

    const openRes = await guard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    expect(openRes.ok).toBe(true)
    if (!openRes.ok) throw new Error('open failed')
    const sessionId = openRes.data.nativeSessionId
    expect(openRes.data.permissionMode).toBe('ask')
    expect(openRes.data.interactionMode).toBe('plan')

    const trace = readTraceEntries(sb.traceFile)
    const sessionLaunchTrace = trace.find(
      (entry) => Array.isArray(entry.args) && entry.args.includes('--session-id'),
    )
    expect(sessionLaunchTrace).toBeDefined()
    expect(JSON.stringify(sessionLaunchTrace!.args)).not.toContain(realApiKey)
    const envSnap = sessionLaunchTrace!.envSnapshot as Record<string, unknown>
    expect(envSnap.ANTHROPIC_API_KEY).toBeUndefined()
    expect(envSnap.OPENAI_API_KEY).toBeUndefined()
    expect(envSnap.IS_SANDBOX).toBeUndefined()
    expect(envSnap.CLAUDE_CONFIG_DIR).toBe(sb.claudeConfigDir)
    expect(envSnap.DISABLE_TELEMETRY).toBe('1')
    const loadedSettings = sessionLaunchTrace!.settingsLoaded as {
      env: { ANTHROPIC_AUTH_TOKEN: string; ANTHROPIC_API_KEY: string }
      permissions: { defaultMode: string }
    }
    expect(loadedSettings.env.ANTHROPIC_API_KEY).toBe('')
    expect(JSON.stringify(sessionLaunchTrace!.args)).not.toContain(loadedSettings.env.ANTHROPIC_AUTH_TOKEN)

    const sendRes = await guard.sendMessage({
      requestId: 'req-turn-1',
      nativeSessionId: sessionId,
      text: 'Hello Claude',
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    expect(sendRes.ok).toBe(true)

    const dupRes = await guard.sendMessage({
      requestId: 'req-turn-1',
      nativeSessionId: sessionId,
      text: 'Hello Claude',
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    expect(dupRes.ok).toBe(true)
    if (dupRes.ok && dupRes.data.accepted) {
      expect(dupRes.data.deduplicated).toBe(true)
    }

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed')).toBe(true)
    }, { timeout: 5_000 })

    expect(relay.records).toHaveLength(1)
    expect(events.some((e) => e.type === 'text-delta' && e.channel === 'reasoning' && e.delta.includes('Thinking step'))).toBe(true)
    expect(events.some((e) => e.type === 'action-started' && e.toolName === 'Read')).toBe(true)
    expect(events.some((e) => e.type === 'action-completed' && e.status === 'completed')).toBe(true)
    const completed = events.find((e) => e.type === 'turn-completed')
    expect(completed && completed.type === 'turn-completed' ? completed.usage : undefined).toMatchObject({
      inputTokens: 120,
      cacheWriteTokens: 30,
      cacheReadTokens: 50,
      outputTokens: 25,
      totalTokens: 225,
      contextWindowTokens: 200000,
    })

    const serializedEvents = JSON.stringify(events)
    expect(serializedEvents).not.toContain(realApiKey)
    expect(serializedEvents).not.toContain(loadedSettings.env.ANTHROPIC_AUTH_TOKEN)
    expect(JSON.stringify(loggedRecords)).not.toContain(realApiKey)

    const updatedOpts = await adapter.readOptions({ projectFolder: sb.projectFolder })
    expect(updatedOpts.contextWindowTokens).toBe(200000)

    expect(fs.existsSync(path.join(sb.claudeConfigDir, 'projects', `${sessionId}.jsonl`))).toBe(true)
    await guard.close({ nativeSessionId: sessionId, reason: 'close' })
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    const resumeRes = await guard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'accept-edits',
      nativeSessionId: sessionId,
    })
    expect(resumeRes.ok).toBe(true)
    const traceAfterResume = readTraceEntries(sb.traceFile)
    expect(
      traceAfterResume.some(
        (entry) => Array.isArray(entry.args) && entry.args.includes('--resume') && entry.args.includes(sessionId),
      ),
    ).toBe(true)
    await guard.close({ reason: 'shutdown' })
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    // Verify mid-stream stream_event message_delta accumulates message_start tokens directly without HTTP gateway usage
    const streamUsageAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: realApiKey }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'stream-delta-usage-no-http',
      },
    })
    const streamUsageGuard = createNativeChatGuard(streamUsageAdapter, { userHome: sb.homeDir })
    cleanups.push(() => streamUsageGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const streamUsageEvents: NativeChatGuardEvent[] = []
    streamUsageGuard.subscribe((e) => streamUsageEvents.push(e))

    const openDelta = await streamUsageGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    if (!openDelta.ok) throw new Error('openDelta failed')
    await streamUsageGuard.sendMessage({
      requestId: 'req-delta-usage',
      nativeSessionId: openDelta.data.nativeSessionId,
      text: 'Check stream delta usage',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => {
      expect(streamUsageEvents.some((e) => e.type === 'turn-completed')).toBe(true)
    })
    const usageEvents = streamUsageEvents.filter((e) => e.type === 'usage')
    expect(usageEvents.length).toBeGreaterThanOrEqual(1)
    const firstUsageEv = usageEvents[0]
    expect(firstUsageEv.type === 'usage' ? firstUsageEv.usage : undefined).toEqual({
      inputTokens: 210,
      cacheWriteTokens: 45,
      cacheReadTokens: 80,
      outputTokens: 19,
      totalTokens: 354,
    })
  })

  it('isolates subagent frames, filters quiet <synthetic>, maps <synthetic> errors safely without leaking secrets, and supports single-turn exclusivity', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const realKey = 'sk-ant-real-secret-888888'
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: realKey }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'subagent-and-synthetic',
      },
    })
    const guard = createNativeChatGuard(adapter, { userHome: sb.homeDir })
    cleanups.push(() => guard.close({ reason: 'shutdown' }).then(() => undefined))

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((e) => events.push(e))

    const opened = await guard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    await guard.sendMessage({
      requestId: 'req-sub-1',
      nativeSessionId: opened.data.nativeSessionId,
      text: 'Run subagent',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    const textCombined = events
      .filter((e) => e.type === 'text-delta')
      .map((e) => (e.type === 'text-delta' ? e.delta : ''))
      .join('')
    expect(textCombined).toBe('Main root reply')
    expect(textCombined).not.toContain('SUBAGENT_SECRET_THOUGHT')
    expect(textCombined).not.toContain('No response requested')
    await guard.close({ reason: 'shutdown' })

    const errAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: realKey }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'synthetic-error-leak',
        FAKE_CLAUDE_LEAK_SECRET: realKey,
      },
    })
    const errGuard = createNativeChatGuard(errAdapter, { userHome: sb.homeDir })
    cleanups.push(() => errGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const errEvents: NativeChatGuardEvent[] = []
    errGuard.subscribe((e) => errEvents.push(e))

    const openErr = await errGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    if (!openErr.ok) throw new Error('expected open')
    await errGuard.sendMessage({
      requestId: 'req-syn-err',
      nativeSessionId: openErr.data.nativeSessionId,
      text: 'Trigger err',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => {
      expect(errEvents.some((e) => e.type === 'turn-failed')).toBe(true)
    })
    expect(JSON.stringify(errEvents)).not.toContain(realKey)
    expect(errEvents.some((e) => e.type === 'text-delta')).toBe(false)
  })

  it('handles can_use_tool allow-once WITHOUT updatedPermissions, blocks allow-always, handles control_cancel_request, and isolates single turn', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-approval-key' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'approval-flow',
        FAKE_CLAUDE_TRACE_FILE: sb.traceFile,
      },
    })
    const guard = createNativeChatGuard(adapter, { userHome: sb.homeDir })
    cleanups.push(() => guard.close({ reason: 'shutdown' }).then(() => undefined))

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((e) => events.push(e))

    const opened = await guard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    if (!opened.ok) throw new Error('open failed')
    const sid = opened.data.nativeSessionId

    await guard.sendMessage({
      requestId: 'req-app-1',
      nativeSessionId: sid,
      text: 'Run ls',
      permissionMode: 'ask',
    })

    const secondSend = await guard.sendMessage({
      requestId: 'req-app-2',
      nativeSessionId: sid,
      text: 'Concurrent send',
      permissionMode: 'ask',
    })
    expect(secondSend.ok).toBe(true)
    if (secondSend.ok) {
      expect(secondSend.data.accepted).toBe(false)
      if (!secondSend.data.accepted) {
        expect(secondSend.data.code).toBe('TURN_ALREADY_RUNNING')
      }
    }

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })
    const approvalReq = events.find((e) => e.type === 'approval-requested')
    if (!approvalReq || approvalReq.type !== 'approval-requested') {
      throw new Error('missing approval request')
    }
    expect(approvalReq.allowedDecisions).toEqual(['allow-once', 'deny'])

    const rejectAlways = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId: approvalReq.approvalId,
      decision: 'allow-always' as never,
    })
    expect(rejectAlways.ok).toBe(false)
    if (!rejectAlways.ok) {
      expect(rejectAlways.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    }

    const allowOnce = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId: approvalReq.approvalId,
      decision: 'allow-once',
    })
    expect(allowOnce.ok).toBe(true)

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    const trace = readTraceEntries(sb.traceFile)
    const controlRespEntry = trace.find((e) => e.inboundControlResponse)
    expect(controlRespEntry).toBeDefined()
    const wireResp = (controlRespEntry!.inboundControlResponse as { response: Record<string, unknown> }).response
    expect(wireResp).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'echo hello' },
      toolUseID: 'tool_bash_1',
    })
    expect('updatedPermissions' in wireResp).toBe(false)

    await guard.close({ reason: 'shutdown' })

    const cancelAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-cancel-key' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'ask-user-question-cancel',
      },
    })
    const cancelGuard = createNativeChatGuard(cancelAdapter, { userHome: sb.homeDir })
    cleanups.push(() => cancelGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const cancelEvents: NativeChatGuardEvent[] = []
    cancelGuard.subscribe((e) => cancelEvents.push(e))
    const openCancel = await cancelGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'full-access',
    })
    if (!openCancel.ok) throw new Error('open cancel failed')
    await cancelGuard.sendMessage({
      requestId: 'req-cancel-ask',
      nativeSessionId: openCancel.data.nativeSessionId,
      text: 'Ask me',
      permissionMode: 'full-access',
    })
    await vi.waitFor(() => {
      expect(cancelEvents.some((e) => e.type === 'turn-completed')).toBe(true)
    })
    const askEv = cancelEvents.find((e) => e.type === 'approval-requested')
    expect(askEv).toBeDefined()
    if (askEv && askEv.type === 'approval-requested') {
      const staleReply = await cancelGuard.respondApproval({
        nativeSessionId: openCancel.data.nativeSessionId,
        approvalId: askEv.approvalId,
        decision: 'allow-once',
      })
      expect(staleReply.ok).toBe(false)
      if (!staleReply.ok) {
        expect(staleReply.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')
      }
    }
    await cancelGuard.close({ reason: 'shutdown' })

    const interactiveAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-interactive' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'ask-and-exit-plan',
        FAKE_CLAUDE_TRACE_FILE: sb.traceFile,
      },
    })
    const interactiveGuard = createNativeChatGuard(interactiveAdapter, { userHome: sb.homeDir })
    cleanups.push(() => interactiveGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const interactiveEvents: NativeChatGuardEvent[] = []
    interactiveGuard.subscribe((e) => interactiveEvents.push(e))

    const openInteractive = await interactiveGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'full-access',
    })
    if (!openInteractive.ok) throw new Error('openInteractive failed')
    await interactiveGuard.sendMessage({
      requestId: 'req-ask-plan',
      nativeSessionId: openInteractive.data.nativeSessionId,
      text: 'Plan and ask',
      permissionMode: 'full-access',
    })

    await vi.waitFor(() => {
      expect(
        interactiveEvents.some((e) => e.type === 'approval-requested' && e.toolName === 'AskUserQuestion'),
      ).toBe(true)
    })
    const askReq = interactiveEvents.find(
      (e) => e.type === 'approval-requested' && e.toolName === 'AskUserQuestion',
    )
    if (!askReq || askReq.type !== 'approval-requested') throw new Error('missing AskUserQuestion')
    await interactiveGuard.respondApproval({
      nativeSessionId: openInteractive.data.nativeSessionId,
      approvalId: askReq.approvalId,
      decision: 'allow-once',
      reason: 'Staging',
    })

    await vi.waitFor(() => {
      expect(
        interactiveEvents.some((e) => e.type === 'approval-requested' && e.toolName === 'ExitPlanMode'),
      ).toBe(true)
    })
    const exitReq = interactiveEvents.find(
      (e) => e.type === 'approval-requested' && e.toolName === 'ExitPlanMode',
    )
    if (!exitReq || exitReq.type !== 'approval-requested') throw new Error('missing ExitPlanMode')
    await interactiveGuard.respondApproval({
      nativeSessionId: openInteractive.data.nativeSessionId,
      approvalId: exitReq.approvalId,
      decision: 'deny',
      reason: 'Need revisions',
    })

    await vi.waitFor(() => {
      expect(interactiveEvents.some((e) => e.type === 'turn-completed')).toBe(true)
    })
    const interactiveDone = interactiveEvents.find((e) => e.type === 'turn-completed')
    expect(interactiveDone && interactiveDone.type === 'turn-completed' ? interactiveDone.text : '').toBe(
      'ask=true,plan=false',
    )
  })

  it('rejects permission mismatches via guard + forceKill, supports stopTurn & accountSwitched inflight abort, and cleans all temp settings', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const initMismatchAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-mismatch' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'init-mismatch-bypass',
      },
    })
    const initMismatchGuard = createNativeChatGuard(initMismatchAdapter, { userHome: sb.homeDir })
    const badOpen = await initMismatchGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    expect(badOpen.ok).toBe(false)
    if (!badOpen.ok) {
      expect(badOpen.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    }
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    const runtimeMismatchAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-mismatch-2' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'turn-mismatch-bypass',
      },
    })
    const runtimeMismatchGuard = createNativeChatGuard(runtimeMismatchAdapter, { userHome: sb.homeDir })
    cleanups.push(() => runtimeMismatchGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const runtimeEvents: NativeChatGuardEvent[] = []
    runtimeMismatchGuard.subscribe((e) => runtimeEvents.push(e))
    const openRuntime = await runtimeMismatchGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    if (!openRuntime.ok) throw new Error('openRuntime failed')
    await runtimeMismatchGuard.sendMessage({
      requestId: 'req-runtime-mismatch',
      nativeSessionId: openRuntime.data.nativeSessionId,
      text: 'Trigger elevation mismatch',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => {
      expect(
        runtimeEvents.some((e) => e.type === 'turn-failed' && e.error.code === 'PERMISSION_MODE_UNSUPPORTED'),
      ).toBe(true)
    })
    await vi.waitFor(() => {
      expect(fs.readdirSync(sb.tempRootDir)).toEqual([])
    })

    let upstreamAborted = false
    relay.setHandler((_req, res) => {
      res.on('close', () => {
        if (!res.writableEnded) {
          upstreamAborted = true
        }
      })
    })

    const hangAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-hang-key' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      stopGracefulTimeoutMs: 120,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'hang-turn-until-kill',
      },
    })
    const hangGuard = createNativeChatGuard(hangAdapter, { userHome: sb.homeDir })
    cleanups.push(() => hangGuard.close({ reason: 'shutdown' }).then(() => undefined))

    const openHang = await hangGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    if (!openHang.ok) throw new Error('openHang failed')

    await hangGuard.sendMessage({
      requestId: 'req-hang-1',
      nativeSessionId: openHang.data.nativeSessionId,
      text: 'Hang upstream',
      permissionMode: 'ask',
    })

    await vi.waitFor(() => {
      expect(relay.records.length).toBeGreaterThanOrEqual(1)
    })

    const switchRes = await hangGuard.accountSwitched()
    expect(switchRes.closedSessionIds).toContain(openHang.data.nativeSessionId)
    expect(switchRes.unclosedSessionIds).toEqual([])
    await vi.waitFor(() => {
      expect(upstreamAborted).toBe(true)
    })
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    const afterSwitchSend = await hangGuard.sendMessage({
      requestId: 'req-after-switch',
      nativeSessionId: openHang.data.nativeSessionId,
      text: 'Stale session',
      permissionMode: 'ask',
    })
    expect(afterSwitchSend.ok).toBe(false)
    if (!afterSwitchSend.ok) {
      expect(afterSwitchSend.error.code).toBe('ACCOUNT_SWITCHED')
    }

    relay.setHandler(null)
    const stopAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-stop-key' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      stopGracefulTimeoutMs: 120,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'interrupt-settle',
      },
    })
    const stopGuard = createNativeChatGuard(stopAdapter, { userHome: sb.homeDir })
    cleanups.push(() => stopGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const openStop = await stopGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    if (!openStop.ok) throw new Error('openStop failed')
    await stopGuard.sendMessage({
      requestId: 'req-stop-1',
      nativeSessionId: openStop.data.nativeSessionId,
      text: 'Interrupt me cleanly',
      permissionMode: 'ask',
    })
    const stoppedGraceful = await stopGuard.stopTurn({
      nativeSessionId: openStop.data.nativeSessionId,
      timeoutMs: 300,
    })
    expect(stoppedGraceful.ok).toBe(true)
    await stopGuard.close({ reason: 'close' })
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])

    const hangForeverEnvAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-stop2' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      stopGracefulTimeoutMs: 100,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'hang-forever',
      },
    })
    const stopGuard2 = createNativeChatGuard(hangForeverEnvAdapter, { userHome: sb.homeDir })
    cleanups.push(() => stopGuard2.close({ reason: 'shutdown' }).then(() => undefined))
    const openStop2 = await stopGuard2.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
    })
    if (!openStop2.ok) throw new Error('openStop2 failed')
    await stopGuard2.sendMessage({
      requestId: 'req-stop-2',
      nativeSessionId: openStop2.data.nativeSessionId,
      text: 'Wait forever',
      permissionMode: 'ask',
    })
    const stopped = await stopGuard2.stopTurn({
      nativeSessionId: openStop2.data.nativeSessionId,
      timeoutMs: 150,
    })
    expect(stopped.ok).toBe(true)
    await hangForeverEnvAdapter.forceTerminate()
    await stopGuard2.close({ reason: 'shutdown' })
    expect(fs.readdirSync(sb.tempRootDir)).toEqual([])
  })
})
