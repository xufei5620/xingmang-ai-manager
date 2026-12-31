import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { networkAuthenticationMessage } from '../../network-failure'
import { relayQuotaFailureMessages } from '../../relay-quota-failure'
import { createNativeChatGuard } from '../guard'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NativeChatAdapterError,
  mapErrorToNativeChatError,
  toStoredQuotaFailure,
  type NativeChatAdapterEvent,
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
import * as loopback from './loopback-gateway'
import * as streamClient from './stream-client'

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
    expect(openReleaseCount).toBe(1)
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
    expect(envSnap.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe('1')
    expect(envSnap.CLAUDE_CODE_MAX_RETRIES).toBe('0')
    expect(sessionLaunchTrace!.args).toContain('--setting-sources=')
    expect(sessionLaunchTrace!.args).toContain('--strict-mcp-config')
    const loadedSettings = sessionLaunchTrace!.settingsLoaded as {
      env: {
        ANTHROPIC_AUTH_TOKEN: string
        ANTHROPIC_API_KEY: string
        CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: string
        CLAUDE_CODE_MAX_RETRIES: string
      }
      permissions: { defaultMode: string }
    }
    expect(loadedSettings.env.ANTHROPIC_API_KEY).toBe('')
    expect(loadedSettings.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe('1')
    expect(loadedSettings.env.CLAUDE_CODE_MAX_RETRIES).toBe('0')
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

  it.each(['complete', 'fail', 'stop'])('2684-16: flushes held text and reasoning once on %s without leaking split secrets', async (outcome) => {
    const sb = makeSandbox()
    // Both channels end in "y", a prefix of the fake credential regardless of the random loopback token.
    const secret = 'y-private-stream-test'
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: secret }),
      allowLoopbackUpstream: true,
      fetchImpl: async () => Response.json({}),
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'buffered-stream-tail',
        FAKE_CLAUDE_STREAM_SECRET: secret,
      },
    })
    const guard = createNativeChatGuard(adapter, { userHome: sb.homeDir, sensitiveValues: [secret] })
    cleanups.push(() => guard.close({ reason: 'shutdown' }).then(() => undefined))
    const adapterEvents: NativeChatAdapterEvent[] = []
    const guardEvents: NativeChatGuardEvent[] = []
    adapter.subscribe((event) => adapterEvents.push(event))
    guard.subscribe((event) => guardEvents.push(event))
    const opened = await guard.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    if (!opened.ok) throw new Error('expected open')
    const { nativeSessionId } = opened.data
    const requestId = `tail-${outcome}`
    const sent = await guard.sendMessage({ nativeSessionId, requestId, permissionMode: 'ask', text: outcome })
    if (!sent.ok || !sent.data.accepted) throw new Error('expected accepted message')
    const { turnId } = sent.data
    const joined = (events: readonly NativeChatAdapterEvent[], channel: 'text' | 'reasoning') => events.map((event) =>
      event.type === 'text-delta' && (event.channel ?? 'text') === channel ? event.delta : '',
    ).join('')
    const expectedText = '回答 [REDACTED] 末字y'
    const expectedReasoning = '思考 [REDACTED] 尾字y'
    if (outcome === 'stop') {
      await vi.waitFor(() => expect(joined(guardEvents, 'text')).toBe(expectedText.slice(0, -1)))
      expect(joined(guardEvents, 'reasoning')).toBe(expectedReasoning.slice(0, -1))
      await expect(guard.stopTurn({ nativeSessionId, requestId, turnId })).resolves.toMatchObject({
        ok: true, data: { stopped: true, forced: false },
      })
    }
    const terminal = outcome === 'fail' ? 'turn-failed' : 'turn-completed'
    await vi.waitFor(() => expect(adapterEvents.at(-1)?.type).toBe(terminal))
    if (outcome === 'stop') {
      // The adapter had not handed over its last held character when the guard
      // closed the door. Losing it is accepted; reopening the door is not.
      expect(joined(guardEvents, 'text')).toBe(expectedText.slice(0, -1))
      expect(joined(guardEvents, 'reasoning')).toBe(expectedReasoning.slice(0, -1))
      expect(guardEvents.some((event) => event.type === 'turn-completed')).toBe(false)
    }
    for (const events of outcome === 'stop' ? [adapterEvents] : [adapterEvents, guardEvents]) {
      expect(joined(events, 'text')).toBe(expectedText)
      expect(joined(events, 'reasoning')).toBe(expectedReasoning)
      expect(events.at(-1)?.type).toBe(terminal)
      if (outcome !== 'fail') expect(events.at(-1)).toMatchObject({ text: joined(events, 'text') })
      const tails = events.filter((event) => event.type === 'text-delta' && event.delta === 'y')
      expect(tails).toHaveLength(2)
      for (const tail of tails) expect(tail).toMatchObject({ nativeSessionId, requestId, turnId })
      expect(JSON.stringify(events)).not.toContain(secret)
    }
  })

  it('preserves the observed quota reason through Claude turn failures without exposing relay text', async () => {
    const sb = makeSandbox()
    const fetchImpl = vi.fn<typeof fetch>()
    let siteId: 'api' | 'xm' = 'api'
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fake-credential' }),
      getQuotaContext: () => ({ siteId }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: { ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, CLAUDE_CONFIG_DIR: sb.claudeConfigDir },
      fetchImpl,
    })
    cleanups.push(() => adapter.close({ reason: 'shutdown' }).then(() => undefined))
    const events: NativeChatAdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))
    const { nativeSessionId } = await adapter.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    const billing = { type: 'billing_error', message: 'insufficient balance' }
    for (const [site, status, error, code, actionHint, outerType] of [
      ['api', 403, billing, 'INSUFFICIENT_BALANCE', 'topup'],
      ['xm', 403, { type: 'new_api_error', message: '用户额度不足, 剩余额度: ＄0.00 (request id: private-detail)' }, 'INSUFFICIENT_BALANCE', 'topup', 'error'],
      ['xm', 403, { type: 'new_api_error', message: '预扣费额度失败, 剩余额度: 0' }, 'INSUFFICIENT_BALANCE', 'topup', 'error'],
      ['xm', 403, { type: 'new_api_error', message: '用户额度不足, insufficient quota' }, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry', 'error'],
      ['xm', 403, { type: 'new_api_error', message: '预扣费额度失败, usageLimitExceeded' }, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry', 'error'],
      ['xm', 403, { type: 'subscription_quota_exceeded', code: 'insufficient_user_quota', message: '用户额度不足' }, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry', 'error'],
      ['api', 403, { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry', 'API_KEY_QUOTA_EXHAUSTED'],
      ['api', 403, { code: 'INSUFFICIENT_BALANCE', message: 'API key 额度已用完' }, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry'],
      ['xm', 403, { code: 'pre_consume_token_quota_failed', message: '用户额度不足, 剩余额度: 0' }, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry'],
      ['xm', 403, billing, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry'],
      ['api', 429, { code: 'insufficient_quota', message: 'API key 额度已用完 private-detail' }, 'CHAT_ALLOWANCE_LIMIT', 'configure-tool'],
      ['xm', 403, { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅 private-detail' }, 'SUBSCRIPTION_LIMIT', 'choose-other-payment'],
      ['api', 403, { type: 'billing_error', message: 'api key 每日限额已用完' }, 'CHAT_ALLOWANCE_LIMIT', 'retry'],
      ['xm', 403, { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅: no active subscription' }, 'SUBSCRIPTION_LIMIT', 'choose-other-payment'],
      ['api', 403, { code: 'insufficient_quota', message: 'Upstream provider error: insufficient account balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry'],
      ['api', 403, { code: 'API_KEY_EXPIRED', message: 'private-detail' }, 'TOOL_NOT_CONFIGURED', 'retry'],
    ] as const) {
      siteId = site
      fetchImpl.mockResolvedValueOnce(Response.json({ type: outerType, error }, { status }))
      const requestId = `quota-${code}-${fetchImpl.mock.calls.length}`
      await adapter.sendMessage({ nativeSessionId, requestId, permissionMode: 'ask', text: 'hi' })
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({
        type: 'turn-failed', requestId, error: { code, actionHint, retryable: code === 'MODEL_TEMPORARILY_UNAVAILABLE' },
      }))
      const last = events.at(-1)
      if (last?.type !== 'turn-failed') throw new Error('missing quota refusal')
      if (error.message.includes('每日')) expect(last.error.customerMessage).toContain('每日限额')
      if (error.message.includes('no active subscription')) expect(last.error.customerMessage).toContain('没有生效的订阅')
    }
    expect(JSON.stringify(events)).not.toMatch(/insufficient balance|private-detail/)
    expect(fetchImpl).toHaveBeenCalledTimes(16)
  })

  it('keeps model access and input failures specific after processing the Claude result frame', async () => {
    const sb = makeSandbox()
    const fetchImpl = vi.fn<typeof fetch>()
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fake-credential' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: { ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, CLAUDE_CONFIG_DIR: sb.claudeConfigDir },
      fetchImpl,
    })
    cleanups.push(() => adapter.close({ reason: 'shutdown' }).then(() => undefined))
    const events: NativeChatAdapterEvent[] = []
    adapter.subscribe(event => events.push(event))
    const { nativeSessionId } = await adapter.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    for (const [status, message, code, reason] of [
      [403, 'Unauthorized to access group private-demo', 'MODEL_UNAVAILABLE', '不能使用这个分组'],
      [400, 'maximum context length reached', 'CONTEXT_FULL', '上下文'],
      [413, 'payload too large', 'ATTACHMENT_LIMIT_EXCEEDED', '新建对话'],
      [407, 'private-demo', 'NETWORK_ERROR', networkAuthenticationMessage],
      [503, 'no available channel for private-demo', 'MODEL_TEMPORARILY_UNAVAILABLE', '换一个模型'],
    ] as const) {
      fetchImpl.mockResolvedValueOnce(Response.json({ error: { message } }, { status }))
      const requestId = `model-${status}`
      await adapter.sendMessage({ nativeSessionId, requestId, permissionMode: 'ask', text: 'hi' })
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'turn-failed', requestId }))
      expect.soft(events.at(-1)).toMatchObject({ error: { code, customerMessage: expect.stringContaining(reason) } })
    }
    expect(JSON.stringify(events)).not.toContain('private-demo')
    expect(fetchImpl).toHaveBeenCalledTimes(5)
  })

  it('keeps bare 401s out of quota receipts when Claude only emits a synthetic error', async () => {
    const sb = makeSandbox()
    const clients = vi.spyOn(streamClient, 'spawnClaudeStreamClient')
    cleanups.push(() => { clients.mockRestore() })
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-only' }),
      getQuotaContext: () => ({ siteId: 'api' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'synthetic-error-leak',
      },
    })
    cleanups.push(() => adapter.close({ reason: 'shutdown' }).then(() => undefined))
    const events: NativeChatAdapterEvent[] = []
    adapter.subscribe(event => events.push(event))
    const { nativeSessionId } = await adapter.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    const callbacks = clients.mock.calls.at(-1)?.[0].callbacks
    const onFrame = callbacks?.onFrame
    if (!callbacks || !onFrame) throw new Error('missing Claude frame handler')
    for (const [requestId, content] of [['bare', ''], ['blank', ' \t'], ['result', ''], ['forwarded', 'Provider synthetic error']] as const) {
      callbacks.onFrame = frame => onFrame({
        ...frame,
        ...(frame.type === 'assistant' && { message: { model: '<synthetic>', content } }),
        ...(frame.type === (requestId === 'result' ? 'result' : 'assistant') && { apiErrorStatus: 401 }),
      })
      await adapter.sendMessage({ nativeSessionId, requestId, permissionMode: 'ask', text: 'hi' })
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'turn-failed', requestId }))
      const last = events.at(-1)
      if (last?.type !== 'turn-failed') throw new Error('missing synthetic refusal')
      if (content.trim()) {
        expect(last.error.code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
      } else {
        expect.soft(last.error).toMatchObject({
          code: 'TOOL_NOT_CONFIGURED', retryable: false, actionHint: 'retry', customerMessage: relayQuotaFailureMessages.keyInvalid,
        })
        expect.soft(toStoredQuotaFailure(last.error)).toBeUndefined()
      }
    }
  })

  it('uses the current Claude message refusal even after a failed token count', async () => {
    const sb = makeSandbox()
    const gateways = vi.spyOn(loopback, 'startClaudeLoopbackGateway')
    const clients = vi.spyOn(streamClient, 'spawnClaudeStreamClient')
    cleanups.push(() => {
      gateways.mockRestore()
      clients.mockRestore()
    })
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { type: 'billing_error', message: 'insufficient balance' } }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'not found' } }, { status: 404 }))
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-only' }),
      getQuotaContext: () => ({ siteId: 'api' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: { ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, CLAUDE_CONFIG_DIR: sb.claudeConfigDir },
      fetchImpl,
    })
    cleanups.push(() => adapter.close({ reason: 'shutdown' }).then(() => undefined))
    const events: NativeChatAdapterEvent[] = []
    adapter.subscribe(event => events.push(event))
    const { nativeSessionId } = await adapter.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    const gateway: loopback.ClaudeLoopbackGateway | undefined = await gateways.mock.results.at(-1)?.value
    const callbacks = clients.mock.calls.at(-1)?.[0].callbacks
    const onFrame = callbacks?.onFrame
    if (!gateway || !callbacks || !onFrame) throw new Error('missing Claude session')
    const result = new Promise<Parameters<typeof onFrame>[0]>(resolve => {
      callbacks.onFrame = frame => frame.type === 'result' ? resolve(frame) : onFrame(frame)
    })
    await adapter.sendMessage({ nativeSessionId, requestId: 'mixed', permissionMode: 'ask', text: 'hi' })
    const frame = await result
    const response = await fetch(gateway.baseUrl + '/v1/messages/count_tokens', {
      method: 'POST', headers: { Authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' }, body: '{}',
    })
    await response.text()
    expect(response.status).toBe(404)
    onFrame(frame)
    expect(events.at(-1)).toMatchObject({ type: 'turn-failed', error: { code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' } })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('checks an empty Claude success against the refused message but keeps a real answer', async () => {
    const sb = makeSandbox()
    const clients = vi.spyOn(streamClient, 'spawnClaudeStreamClient')
    cleanups.push(() => { clients.mockRestore() })
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      error: { type: 'billing_error', message: 'insufficient balance' },
    }, { status: 403 }))
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fake-credential' }),
      getQuotaContext: () => ({ siteId: 'api' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: { ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, CLAUDE_CONFIG_DIR: sb.claudeConfigDir },
      fetchImpl,
    })
    cleanups.push(() => adapter.close({ reason: 'shutdown' }).then(() => undefined))
    const events: NativeChatAdapterEvent[] = []
    adapter.subscribe(event => events.push(event))
    const { nativeSessionId } = await adapter.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    const callbacks = clients.mock.calls.at(-1)?.[0].callbacks
    const onFrame = callbacks?.onFrame
    if (!callbacks || !onFrame) throw new Error('missing Claude frame handler')
    for (const result of ['已回答', '  ']) {
      // Keep the real loopback refusal and vary only the CLI's terminal frame.
      callbacks.onFrame = frame => onFrame(frame.type === 'result'
        ? { type: 'result', subtype: 'success', is_error: false, result, session_id: frame.session_id } : frame)
      const requestId = result.trim() ? 'answered' : 'empty'
      await adapter.sendMessage({ nativeSessionId, requestId, permissionMode: 'ask', text: 'hi' })
      await vi.waitFor(() => expect(events.filter(event =>
        (event.type === 'turn-failed' || event.type === 'turn-completed') && event.requestId === requestId)).toHaveLength(1))
      expect(events.at(-1)).toMatchObject(result.trim()
        ? { type: 'turn-completed', requestId, text: result }
        : { type: 'turn-failed', requestId, error: { code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' } })
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2)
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
      getQuotaContext: () => ({ siteId: 'api' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'synthetic-error-leak',
        FAKE_CLAUDE_LEAK_SECRET: `${realKey} API key 额度已用完`,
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
    expect(errEvents.find((event) => event.type === 'turn-failed')).toMatchObject({
      error: { code: 'CHAT_ALLOWANCE_LIMIT', actionHint: 'configure-tool' },
    })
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
    const askEv = cancelEvents.find((e) => e.type === 'question-requested')
    expect(askEv).toBeDefined()
    if (askEv && askEv.type === 'question-requested') {
      const staleReply = await cancelGuard.respondQuestion({
        nativeSessionId: openCancel.data.nativeSessionId,
        questionId: askEv.questionId,
        answers: { [askEv.questions[0]!.id]: ['A'] },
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
      expect(interactiveEvents.some((e) => e.type === 'question-requested')).toBe(true)
    })
    const askReq = interactiveEvents.find((e) => e.type === 'question-requested')
    if (!askReq || askReq.type !== 'question-requested') throw new Error('missing AskUserQuestion')
    const ansRes = await interactiveGuard.respondQuestion({
      nativeSessionId: openInteractive.data.nativeSessionId,
      questionId: askReq.questionId,
      answers: { [askReq.questions[0]!.id]: ['Staging'] },
    })
    expect(ansRes).toEqual({ ok: true, data: { questionId: askReq.questionId, accepted: true, unanswered: false } })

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
    }, { timeout: 5_000 })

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

  it('deduplicates canonical resolvedModel IDs, strips default alias, unifies 5 Chinese effort labels, resolves attachments, and rejects skillIds', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const resolvedIdsRequested: string[] = []
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-models-attach-key' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      resolveAttachment: async (att) => {
        resolvedIdsRequested.push(att.attachmentId)
        if (att.attachmentId === 'att-img') {
          return {
            kind: 'image',
            mimeType: 'image/png',
            bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
          }
        }
        if (att.attachmentId === 'att-doc') {
          return { kind: 'text', text: 'Document body text' }
        }
        return null
      },
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_ALIAS_MODELS: '1',
        FAKE_CLAUDE_SCENARIO: 'echo-content-blocks',
      },
    })
    cleanups.push(() => adapter.forceTerminate())

    const opts = await adapter.readOptions({ projectFolder: sb.projectFolder })
    expect(opts.models.map((m) => m.id)).toEqual(['claude-opus-5-6', 'claude-fable-5-2', 'claude-sonnet-5-6'])
    expect(opts.models.map((m) => m.displayName)).toEqual(['claude-opus-5-6', 'claude-fable-5-2', 'claude-sonnet-5-6'])
    expect(opts.models.some((m) => m.id === 'default')).toBe(false)
    expect(opts.defaultModelId).toBe('claude-opus-5-6')
    expect(opts.effortOptions).toEqual([
      { id: 'low', displayName: '低' },
      { id: 'medium', displayName: '中', isDefault: true },
      { id: 'high', displayName: '高' },
      { id: 'xhigh', displayName: '极高' },
      { id: 'max', displayName: '最高' },
    ])

    const guard = createNativeChatGuard(adapter, { userHome: sb.homeDir })
    cleanups.push(() => guard.close({ reason: 'shutdown' }).then(() => undefined))
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((e) => events.push(e))

    const openRes = await guard.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    expect(openRes.ok).toBe(true)
    if (!openRes.ok) throw new Error('open failed')
    const sid = openRes.data.nativeSessionId

    const skillRejected = await guard.sendMessage({
      requestId: 'req-skill-reject',
      nativeSessionId: sid,
      text: 'use skill',
      skillIds: ['my-skill'],
      permissionMode: 'ask',
    })
    expect(skillRejected.ok).toBe(false)
    if (!skillRejected.ok) expect(skillRejected.error.code).toBe('SKILL_UNSUPPORTED')

    const missingAttRejected = await guard.sendMessage({
      requestId: 'req-att-missing',
      nativeSessionId: sid,
      text: 'missing att',
      attachments: [{ attachmentId: 'missing-id', name: 'gone.png', kind: 'image', mimeType: 'image/png', sizeBytes: 12 }],
      permissionMode: 'ask',
    })
    expect(missingAttRejected.ok).toBe(false)
    if (!missingAttRejected.ok) expect(missingAttRejected.error.code).toBe('ATTACHMENT_NOT_FOUND')

    const validSend = await guard.sendMessage({
      requestId: 'req-att-ok',
      nativeSessionId: sid,
      text: 'with files',
      attachments: [
        { attachmentId: 'att-img', name: 'pic.png', kind: 'image', mimeType: 'image/png', sizeBytes: 68 },
        { attachmentId: 'att-doc', name: 'note.txt', kind: 'text', mimeType: 'text/plain', sizeBytes: 18 },
      ],
      permissionMode: 'ask',
    })
    expect(validSend.ok).toBe(true)
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn-completed')).toBe(true))
    const doneEvt = events.find((e) => e.type === 'turn-completed')
    expect(doneEvt && doneEvt.type === 'turn-completed' ? doneEvt.text : '').toBe('text:with files|image:image/png|document:text/plain')
    expect(resolvedIdsRequested).toEqual(['missing-id', 'att-img', 'att-doc'])
  })

  it('never fabricates AskUserQuestion answers on partial skip/unanswered/malformed, enforces plan per turn while allowing ExitPlanMode exit+reenter, and fails closed when forceKill stays alive', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    // 1. Plan mode silent fallback to 'default' or null must fail closed
    for (const badScenario of ['turn-plan-silent-default', 'turn-null-permission']) {
      const badAdapter = createClaudeNativeChatAdapter({
        resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-plan-guard' }),
        allowLoopbackUpstream: true,
        tempRootDir: sb.tempRootDir,
        resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
        env: {
          ...process.env,
          HOME: sb.homeDir,
          USERPROFILE: sb.homeDir,
          CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
          FAKE_CLAUDE_SCENARIO: badScenario,
        },
      })
      const badGuard = createNativeChatGuard(badAdapter, { userHome: sb.homeDir })
      const badEvents: NativeChatGuardEvent[] = []
      badGuard.subscribe((e) => badEvents.push(e))
      const openBad = await badGuard.openOrResumeSession({
        projectFolder: sb.projectFolder,
        permissionMode: 'ask',
        interactionMode: 'plan',
      })
      if (!openBad.ok) throw new Error(`openBad failed for ${badScenario}`)
      await badGuard.sendMessage({
        requestId: `req-${badScenario}`,
        nativeSessionId: openBad.data.nativeSessionId,
        text: 'check plan',
        permissionMode: 'ask',
        interactionMode: 'plan',
      })
      await vi.waitFor(() => {
        expect(badEvents.some((e) => e.type === 'turn-failed' && e.error.code === 'PERMISSION_MODE_UNSUPPORTED')).toBe(true)
      })
      await badGuard.close({ reason: 'shutdown' })
    }

    // 2. ExitPlanMode approved exit in Turn 1 + re-entering plan mode in Turn 2
    const planAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-plan-reenter' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'plan-exit-and-reenter',
      },
    })
    const planGuard = createNativeChatGuard(planAdapter, { userHome: sb.homeDir })
    cleanups.push(() => planGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const planEvents: NativeChatGuardEvent[] = []
    planGuard.subscribe((e) => planEvents.push(e))
    const openPlan = await planGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    if (!openPlan.ok) throw new Error('openPlan failed')
    await planGuard.sendMessage({
      requestId: 'req-plan-t1',
      nativeSessionId: openPlan.data.nativeSessionId,
      text: 'exit-plan',
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    await vi.waitFor(() => expect(planEvents.some((e) => e.type === 'approval-requested')).toBe(true))
    const epReq = planEvents.find((e) => e.type === 'approval-requested')
    if (!epReq || epReq.type !== 'approval-requested') throw new Error('missing ExitPlanMode')
    await planGuard.respondApproval({
      nativeSessionId: openPlan.data.nativeSessionId,
      approvalId: epReq.approvalId,
      decision: 'allow-once',
    })
    await vi.waitFor(() => expect(planEvents.some((e) => e.type === 'turn-completed' && e.requestId === 'req-plan-t1')).toBe(true))

    await planGuard.sendMessage({
      requestId: 'req-plan-t2',
      nativeSessionId: openPlan.data.nativeSessionId,
      text: 'second-plan-turn',
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    await vi.waitFor(() => expect(planEvents.some((e) => e.type === 'turn-completed' && e.requestId === 'req-plan-t2')).toBe(true))
    const t2Done = planEvents.find((e) => e.type === 'turn-completed' && e.requestId === 'req-plan-t2')
    expect(t2Done && t2Done.type === 'turn-completed' ? t2Done.text : '').toBe('turn-mode:plan')

    // 3. AskUserQuestion partial skip, full unanswered, malformed options/exceed limits, and constructor key
    const qScript = path.join(sb.root, 'fake-q-cli.cjs')
    fs.writeFileSync(
      qScript,
      String.raw`
const readline = require('node:readline');
let reqIdx = 0;
const replies = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
function send(f) { process.stdout.write(JSON.stringify(f) + '\n'); }
const waiters = new Map();
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === 'control_response') {
    const r = f.response || {};
    replies.push(r.response);
    const w = waiters.get(r.request_id);
    if (w) { waiters.delete(r.request_id); w(r.response); }
    return;
  }
  if (f.type === 'control_request') {
    const sub = f.request.subtype;
    if (sub === 'initialize') return send({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: { current_permission_mode: 'default' } } });
    if (sub === 'list_models') return send({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: { models: [{ value: 'claude-sonnet-5-6', displayName: 'claude-sonnet-5-6' }] } } });
    if (sub === 'get_settings') return send({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: { effective: { permissions: { defaultMode: 'default' } }, applied: {} } } });
    return send({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: {} } });
  }
  if (f.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: 'sq1', model: 'claude-sonnet-5-6', permissionMode: 'default' });
    const ask = (input) => new Promise((resolve) => {
      const id = 'qr_' + (++reqIdx);
      waiters.set(id, resolve);
      send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu_' + id, input } });
    });
    // 1. Valid multi-question incl built-in key 'constructor'
    const r1 = await ask({ questions: [
      { id: 'constructor', question: 'Q Builtin?', options: [{ label: 'Opt1' }, { label: 'Opt2' }] },
      { id: 'q-skip', question: 'Q Skipped?', options: [{ label: 'DefaultOpt1' }, { label: 'DefaultOpt2' }] },
    ] });
    // 2. Valid single question -> full skip unanswered
    const r2 = await ask({ questions: [{ question: 'Skip whole?', options: [{ label: 'FirstChoice' }] }] });
    // 3. Malformed options ('invalid') -> rejected directly as deny
    const r3 = await ask({ questions: [{ question: 'Malformed?', options: 'invalid' }] });
    send({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ r1, r2, r3 }), session_id: 'sq1' });
  }
});
`,
      'utf8',
    )
    const qAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-q-contract' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [qScript] }),
      env: { ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, CLAUDE_CONFIG_DIR: sb.claudeConfigDir },
    })
    const qGuard = createNativeChatGuard(qAdapter, { userHome: sb.homeDir })
    cleanups.push(() => qGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const qEvents: NativeChatGuardEvent[] = []
    qGuard.subscribe((e) => qEvents.push(e))
    const openQ = await qGuard.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    if (!openQ.ok) throw new Error('openQ failed')
    await qGuard.sendMessage({
      requestId: 'req-q-multi',
      nativeSessionId: openQ.data.nativeSessionId,
      text: 'ask questions',
      permissionMode: 'ask',
    })

    await vi.waitFor(() => expect(qEvents.filter((e) => e.type === 'question-requested')).toHaveLength(1))
    const q1 = qEvents.find((e) => e.type === 'question-requested')
    if (!q1 || q1.type !== 'question-requested') throw new Error('missing q1')
    await qGuard.respondQuestion({
      nativeSessionId: openQ.data.nativeSessionId,
      questionId: q1.questionId,
      answers: { constructor: ['Opt2'] },
    })

    await vi.waitFor(() => expect(qEvents.filter((e) => e.type === 'question-requested')).toHaveLength(2))
    const q2 = qEvents.filter((e) => e.type === 'question-requested')[1]
    if (!q2 || q2.type !== 'question-requested') throw new Error('missing q2')
    await qGuard.respondQuestion({
      nativeSessionId: openQ.data.nativeSessionId,
      questionId: q2.questionId,
      unanswered: true,
    })

    await vi.waitFor(() => expect(qEvents.some((e) => e.type === 'turn-completed')).toBe(true))
    expect(qEvents.filter((e) => e.type === 'question-requested')).toHaveLength(2)
    const qDone = qEvents.find((e) => e.type === 'turn-completed')
    const parsedSummary = JSON.parse(qDone && qDone.type === 'turn-completed' ? qDone.text ?? '{}' : '{}') as {
      r1: { behavior: string; updatedInput: { answers: Record<string, string> } }
      r2: { behavior: string }
      r3: { behavior: string }
    }
    expect(parsedSummary.r1.behavior).toBe('allow')
    expect(parsedSummary.r1.updatedInput.answers).toEqual({ 'Q Builtin?': 'Opt2' })
    expect(Object.hasOwn(parsedSummary.r1.updatedInput.answers, 'Q Skipped?')).toBe(false)
    expect(parsedSummary.r2.behavior).toBe('deny')
    expect(parsedSummary.r3.behavior).toBe('deny')

    // 4. Unkillable process: stopTurn / close / forceTerminate never lie (2667-13)
    let fakeMode: 'probe' | 'session' = 'probe'
    const fakeSessionChild = new EventEmitter() as EventEmitter & {
      pid: number
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
      kill: () => boolean
    }
    fakeSessionChild.pid = 717171
    fakeSessionChild.stdin = new PassThrough()
    fakeSessionChild.stdout = new PassThrough()
    fakeSessionChild.stderr = new PassThrough()
    fakeSessionChild.kill = () => false
    fakeSessionChild.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        const f = JSON.parse(line) as { type?: string; request_id?: string; request?: { subtype?: string } }
        if (f.type === 'control_request' && f.request?.subtype === 'initialize') {
          fakeSessionChild.stdout.write(`${JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: f.request_id, response: { current_permission_mode: 'default' } },
          })}\n`)
        } else if (f.type === 'control_request') {
          fakeSessionChild.stdout.write(`${JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: f.request_id, response: {} },
          })}\n`)
        } else if (f.type === 'user') {
          fakeSessionChild.stdout.write(`${JSON.stringify({
            type: 'system',
            subtype: 'init',
            session_id: 'unkillable_1',
            model: 'claude-sonnet-4-6',
            permissionMode: 'default',
          })}\n`)
        }
      }
    })

    const unkillableAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-unkillable' }),
      allowLoopbackUpstream: true,
      platform: 'win32',
      windowsExecutionMode: 'same-user',
      stopGracefulTimeoutMs: 60,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      spawnProcess: (exe, args, opts) => {
        if (fakeMode === 'probe') {
          fakeMode = 'session'
          return spawn(exe, [...args], opts)
        }
        return fakeSessionChild as unknown as import('node:child_process').ChildProcess
      },
      execTaskkill: async () => undefined,
      env: { ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, CLAUDE_CONFIG_DIR: sb.claudeConfigDir },
    })
    const unkillableGuard = createNativeChatGuard(unkillableAdapter, { userHome: sb.homeDir, defaultForceTerminateTimeoutMs: 120 })
    const openUnkillable = await unkillableGuard.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    if (!openUnkillable.ok) throw new Error('openUnkillable failed')
    await unkillableGuard.sendMessage({
      requestId: 'req-unkillable',
      nativeSessionId: openUnkillable.data.nativeSessionId,
      text: 'hang',
      permissionMode: 'ask',
    })
    const stopFail = await unkillableGuard.stopTurn({ nativeSessionId: openUnkillable.data.nativeSessionId, timeoutMs: 60 })
    expect(stopFail.ok).toBe(true)
    if (stopFail.ok) {
      expect(stopFail.data.stopped).toBe(false)
      expect(stopFail.data.customerMessage).toBe(NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed)
    }
    const closeFail = await unkillableAdapter.close()
    expect(closeFail.closed).toBe(false)
    expect(closeFail.customerMessage).toBe(NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed)
    await expect(unkillableAdapter.forceTerminate()).rejects.toThrow()
    fakeSessionChild.emit('close', 0, null)
    const closeRecovered = await unkillableAdapter.close()
    expect(closeRecovered.closed).toBe(true)
  })

  it('2684-10: closes loopback turnGate + stops tracked background tasks after turn exit and blocks post-turn HTTP requests with 403 x-should-retry=false', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-bg-task-key' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'post-turn-bg-ping',
        FAKE_CLAUDE_TRACE_FILE: sb.traceFile,
      },
    })
    const guard = createNativeChatGuard(adapter, { userHome: sb.homeDir })
    cleanups.push(() => guard.close({ reason: 'shutdown' }).then(() => undefined))

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((e) => events.push(e))

    const opened = await guard.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    if (!opened.ok) throw new Error('open failed')

    await guard.sendMessage({
      requestId: 'req-bg-1',
      nativeSessionId: opened.data.nativeSessionId,
      text: 'Trigger post turn ping',
      permissionMode: 'ask',
    })

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    await vi.waitFor(() => {
      const trace = readTraceEntries(sb.traceFile)
      expect(trace.some((e) => 'postTurnHttpStatus' in e)).toBe(true)
    }, { timeout: 5_000 })

    const trace = readTraceEntries(sb.traceFile)
    const pingEntry = trace.find((e) => 'postTurnHttpStatus' in e)
    expect(pingEntry).toMatchObject({
      postTurnHttpStatus: 403,
      postTurnRetryHeader: 'false',
    })
    expect(JSON.parse(String(pingEntry?.postTurnBody ?? ''))).toMatchObject({
      type: 'error',
      error: {
        type: 'permission_error',
        code: 'TURN_NOT_ACTIVE',
      },
    })
    expect(trace.some((e) => e.stopTaskId === 'bg-task-1')).toBe(true)
    expect(relay.records).toHaveLength(1)
    expect(events.some((e) => e.type === 'turn-failed')).toBe(false)
  })

  it('2684-11: deduplicates thinking + multiple single-block assistant text blocks per message without dropping non-streamed text', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    // Case A: thinking + 2 text blocks in one msgId, each followed by single-block assistant frame
    const multiAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-dedup-key' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'thinking-and-two-text-blocks',
      },
    })
    const multiGuard = createNativeChatGuard(multiAdapter, { userHome: sb.homeDir })
    cleanups.push(() => multiGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const multiEvents: NativeChatGuardEvent[] = []
    multiGuard.subscribe((e) => multiEvents.push(e))

    const openMulti = await multiGuard.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    if (!openMulti.ok) throw new Error('openMulti failed')
    await multiGuard.sendMessage({
      requestId: 'req-dedup-multi',
      nativeSessionId: openMulti.data.nativeSessionId,
      text: 'Dedup multi blocks',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => {
      expect(multiEvents.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    const reasoningText = multiEvents
      .filter((e) => e.type === 'text-delta' && e.channel === 'reasoning')
      .map((e) => (e.type === 'text-delta' ? e.delta : ''))
      .join('')
    const answerText = multiEvents
      .filter((e) => e.type === 'text-delta' && e.channel === 'text')
      .map((e) => (e.type === 'text-delta' ? e.delta : ''))
      .join('')
    expect(reasoningText).toBe('Think step.')
    expect(answerText).toBe('Alpha one.Beta two.')
    await multiGuard.close({ reason: 'shutdown' })

    // Case B: text -> tool_use -> text in same messageId + unstreamed assistant-only block
    const ttAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-dedup-tool-key' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'text-tool-text-same-message',
      },
    })
    const ttGuard = createNativeChatGuard(ttAdapter, { userHome: sb.homeDir })
    cleanups.push(() => ttGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const ttEvents: NativeChatGuardEvent[] = []
    ttGuard.subscribe((e) => ttEvents.push(e))

    const openTt = await ttGuard.openOrResumeSession({ projectFolder: sb.projectFolder, permissionMode: 'ask' })
    if (!openTt.ok) throw new Error('openTt failed')
    await ttGuard.sendMessage({
      requestId: 'req-dedup-tt',
      nativeSessionId: openTt.data.nativeSessionId,
      text: 'Text tool text',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => {
      expect(ttEvents.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    const ttAnswer = ttEvents
      .filter((e) => e.type === 'text-delta' && e.channel === 'text')
      .map((e) => (e.type === 'text-delta' ? e.delta : ''))
      .join('')
    expect(ttAnswer).toBe('Before tool. After tool. Direct block.')
  })

  it('2684-12: recovers target permission mode after approved ExitPlanMode transitions to default and gracefully degrades to ask if restore fails instead of killing session', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    // Case 1: accept-edits + plan -> ExitPlanMode approved -> CLI emits status default -> host recovers acceptEdits -> turn & Turn 2 succeed
    const recoverAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-plan-recover' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'plan-exit-real-default',
      },
    })
    const recoverGuard = createNativeChatGuard(recoverAdapter, { userHome: sb.homeDir })
    cleanups.push(() => recoverGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const recoverEvents: NativeChatGuardEvent[] = []
    recoverGuard.subscribe((e) => recoverEvents.push(e))

    const openRecover = await recoverGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'accept-edits',
      interactionMode: 'plan',
    })
    if (!openRecover.ok) throw new Error('openRecover failed')
    const recSid = openRecover.data.nativeSessionId

    await recoverGuard.sendMessage({
      requestId: 'req-plan-rec-1',
      nativeSessionId: recSid,
      text: 'Plan then run',
      permissionMode: 'accept-edits',
      interactionMode: 'plan',
    })

    await vi.waitFor(() => {
      expect(recoverEvents.some((e) => e.type === 'approval-requested' && e.toolName === 'ExitPlanMode')).toBe(true)
    })
    const exitReq = recoverEvents.find((e) => e.type === 'approval-requested' && e.toolName === 'ExitPlanMode')
    if (!exitReq || exitReq.type !== 'approval-requested') throw new Error('missing ExitPlanMode')
    await recoverGuard.respondApproval({
      nativeSessionId: recSid,
      approvalId: exitReq.approvalId,
      decision: 'allow-once',
    })

    await vi.waitFor(() => {
      expect(recoverEvents.some((e) => e.type === 'turn-completed' && e.requestId === 'req-plan-rec-1')).toBe(true)
    })
    expect(recoverEvents.some((e) => e.type === 'turn-failed')).toBe(false)
    expect(recoverEvents.some((e) => e.type === 'action-started' && e.actionType === 'permission-mode')).toBe(true)
    expect(recoverEvents.some((e) => e.type === 'action-completed' && e.status === 'completed')).toBe(true)

    await recoverGuard.sendMessage({
      requestId: 'req-plan-rec-2',
      nativeSessionId: recSid,
      text: 'Follow-up after exit plan',
      permissionMode: 'accept-edits',
      interactionMode: 'default',
    })
    await vi.waitFor(() => {
      expect(recoverEvents.some((e) => e.type === 'turn-completed' && e.requestId === 'req-plan-rec-2')).toBe(true)
    })
    const recDone2 = recoverEvents.find((e) => e.type === 'turn-completed' && e.requestId === 'req-plan-rec-2')
    expect(recDone2 && recDone2.type === 'turn-completed' ? recDone2.text : '').toContain('Turn mode acceptEdits')
    await recoverGuard.close({ reason: 'shutdown' })

    // Case 2: restore set_permission_mode fails -> gracefully degrades to ask, does NOT kill session
    const degradeAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-plan-degrade' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'plan-exit-real-default',
        FAKE_CLAUDE_PLAN_EXIT_SET_RESULT: 'error',
      },
    })
    const degradeGuard = createNativeChatGuard(degradeAdapter, { userHome: sb.homeDir })
    cleanups.push(() => degradeGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const degEvents: NativeChatGuardEvent[] = []
    degradeGuard.subscribe((e) => degEvents.push(e))

    const openDeg = await degradeGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'full-access',
      interactionMode: 'plan',
    })
    if (!openDeg.ok) throw new Error('openDeg failed')
    const degSid = openDeg.data.nativeSessionId

    await degradeGuard.sendMessage({
      requestId: 'req-plan-deg-1',
      nativeSessionId: degSid,
      text: 'Plan then degrade',
      permissionMode: 'full-access',
      interactionMode: 'plan',
    })
    await vi.waitFor(() => {
      expect(degEvents.some((e) => e.type === 'approval-requested' && e.toolName === 'ExitPlanMode')).toBe(true)
    })
    const degReq = degEvents.find((e) => e.type === 'approval-requested' && e.toolName === 'ExitPlanMode')
    if (!degReq || degReq.type !== 'approval-requested') throw new Error('missing deg ExitPlanMode')
    await degradeGuard.respondApproval({
      nativeSessionId: degSid,
      approvalId: degReq.approvalId,
      decision: 'allow-once',
    })
    await vi.waitFor(() => {
      expect(degEvents.some((e) => e.type === 'turn-completed' && e.requestId === 'req-plan-deg-1')).toBe(true)
    })
    expect(degEvents.some((e) => e.type === 'turn-failed')).toBe(false)
    expect(
      degEvents.some(
        (e) =>
          e.type === 'action-completed' &&
          typeof e.output === 'string' &&
          e.output.includes('每次询问'),
      ),
    ).toBe(true)

    await degradeGuard.sendMessage({
      requestId: 'req-plan-deg-2',
      nativeSessionId: degSid,
      text: 'Continue under ask',
      permissionMode: 'ask',
      interactionMode: 'default',
    })
    await vi.waitFor(() => {
      expect(degEvents.some((e) => e.type === 'turn-completed' && e.requestId === 'req-plan-deg-2')).toBe(true)
    })
  })

  it('rejects runtime effort switches on older CLI (<2.1.50) without applyFlagSettings and fails closed on init model mismatch', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    // 1. CLI 2.1.40 supportsEffort=true, supportsApplyFlagSettings=false
    const oldEffortAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-old-effort' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_VERSION: '2.1.40 (Claude Code)',
      },
    })
    const oldEffortGuard = createNativeChatGuard(oldEffortAdapter, { userHome: sb.homeDir })
    cleanups.push(() => oldEffortGuard.close({ reason: 'shutdown' }).then(() => undefined))

    const openOld = await oldEffortGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
      reasoningEffort: 'medium',
    })
    if (!openOld.ok) throw new Error('openOld failed')
    const oldSid = openOld.data.nativeSessionId

    const switchRejected = await oldEffortGuard.sendMessage({
      requestId: 'req-old-effort-switch',
      nativeSessionId: oldSid,
      text: 'Try switch to high',
      permissionMode: 'ask',
      reasoningEffort: 'high',
    })
    expect(switchRejected.ok).toBe(false)
    if (!switchRejected.ok) {
      expect(switchRejected.error.code).toBe('UNSUPPORTED')
      expect(switchRejected.error.customerMessage).toContain('思考强度')
    }
    expect(relay.records).toHaveLength(0)

    // Session remains healthy for original medium effort
    const normalFollowup = await oldEffortGuard.sendMessage({
      requestId: 'req-old-effort-ok',
      nativeSessionId: oldSid,
      text: 'Continue medium',
      permissionMode: 'ask',
      reasoningEffort: 'medium',
    })
    expect(normalFollowup.ok).toBe(true)
    await oldEffortGuard.close({ reason: 'shutdown' })

    // 2. CLI 2.1.30 supportsEffort=false -> explicit effort at session open throws UNSUPPORTED
    const veryOldAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-very-old' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_VERSION: '2.1.30 (Claude Code)',
      },
    })
    const openVeryOld = await veryOldAdapter
      .openOrResumeSession({
        projectFolder: sb.projectFolder,
        permissionMode: 'ask',
        reasoningEffort: 'high',
      })
      .catch((err) => err)
    expect(openVeryOld).toBeInstanceOf(NativeChatAdapterError)
    expect((openVeryOld as NativeChatAdapterError).code).toBe('UNSUPPORTED')

    // 3. init.model mismatch -> MODEL_UNAVAILABLE with descriptive customerMessage
    const mismatchModelAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-model-mismatch' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_SCENARIO: 'init-model-mismatch',
      },
    })
    const mismatchGuard = createNativeChatGuard(mismatchModelAdapter, { userHome: sb.homeDir })
    cleanups.push(() => mismatchGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const mmEvents: NativeChatGuardEvent[] = []
    mismatchGuard.subscribe((e) => mmEvents.push(e))

    const openMm = await mismatchGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
      modelId: 'claude-sonnet-4-6',
    })
    if (!openMm.ok) throw new Error('openMm failed')
    await mismatchGuard.sendMessage({
      requestId: 'req-model-mismatch',
      nativeSessionId: openMm.data.nativeSessionId,
      text: 'Expect sonnet',
      permissionMode: 'ask',
      modelId: 'claude-sonnet-4-6',
    })
    await vi.waitFor(() => {
      expect(mmEvents.some((e) => e.type === 'turn-failed')).toBe(true)
    })
    const mmFail = mmEvents.find((e) => e.type === 'turn-failed')
    expect(mmFail && mmFail.type === 'turn-failed' ? mmFail.error.code : undefined).toBe('MODEL_UNAVAILABLE')
    expect(mmFail && mmFail.type === 'turn-failed' ? mmFail.error.customerMessage : '').toContain('claude-haiku-unexpected-999')
  })

  it('2684-14: uses short wire alias for set_model without extra probe, falls back to default when sole alias, pre-opens gate for full-only names, and closes gate safely when confirmation fails', async () => {
    const sb = makeSandbox()
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    // 1. Short-alias catalog (both 'default' and 'opus' exist -> prefers 'opus'; 'fable' -> 'claude-fable-5-2'; 'sonnet' -> 'claude-sonnet-5-6')
    const traceAlias = path.join(sb.tempRootDir, 'trace-alias.jsonl')
    const aliasAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-switch-alias' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_ALIAS_MODELS: '1',
        FAKE_CLAUDE_TRACE_FILE: traceAlias,
      },
    })
    const aliasGuard = createNativeChatGuard(aliasAdapter, { userHome: sb.homeDir })
    cleanups.push(() => aliasGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const aliasEvents: NativeChatGuardEvent[] = []
    aliasGuard.subscribe((e) => aliasEvents.push(e))

    const aliasOpen = await aliasGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
      modelId: 'claude-opus-5-6',
    })
    if (!aliasOpen.ok) throw new Error('aliasOpen failed')
    const aliasSid = aliasOpen.data.nativeSessionId

    for (const [idx, nextModel] of ['claude-fable-5-2', 'claude-sonnet-5-6', 'claude-opus-5-6'].entries()) {
      const evStart = aliasEvents.length
      const hitsBefore = relay.records.length
      const res = await aliasGuard.sendMessage({
        requestId: `req-alias-${String(idx)}`,
        nativeSessionId: aliasSid,
        text: `switch to ${nextModel}`,
        permissionMode: 'ask',
        modelId: nextModel,
      })
      expect(res.ok).toBe(true)
      await vi.waitFor(() => {
        expect(aliasEvents.slice(evStart).some((e) => e.type === 'turn-completed')).toBe(true)
      })
      const started = aliasEvents.slice(evStart).find((e) => e.type === 'turn-started')
      expect(started && started.type === 'turn-started' ? started.modelId : undefined).toBe(nextModel)
      expect(relay.records.length - hitsBefore).toBe(1)
    }

    const aliasTraceLines = fs
      .readFileSync(traceAlias, 'utf8')
      .trim()
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { setModel?: string })
      .filter((row) => typeof row.setModel === 'string')
      .map((row) => row.setModel)
    expect(aliasTraceLines).toEqual(['fable', 'sonnet', 'opus'])
    await aliasGuard.close({ nativeSessionId: aliasSid, reason: 'close' })

    // 2. Only 'default' exists for claude-opus-5-6 -> falls back to 'default' on switch back
    const traceDefaultOnly = path.join(sb.tempRootDir, 'trace-default-only.jsonl')
    const defaultOnlyAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-default-only' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_DEFAULT_ONLY: '1',
        FAKE_CLAUDE_TRACE_FILE: traceDefaultOnly,
      },
    })
    const defaultOnlyGuard = createNativeChatGuard(defaultOnlyAdapter, { userHome: sb.homeDir })
    cleanups.push(() => defaultOnlyGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const defaultOnlyEvents: NativeChatGuardEvent[] = []
    defaultOnlyGuard.subscribe((e) => defaultOnlyEvents.push(e))

    const openDefOnly = await defaultOnlyGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
      modelId: 'claude-opus-5-6',
    })
    if (!openDefOnly.ok) throw new Error('openDefOnly failed')
    for (const [idx, nextModel] of ['claude-fable-5-2', 'claude-opus-5-6'].entries()) {
      const evStart = defaultOnlyEvents.length
      const hitsBefore = relay.records.length
      const res = await defaultOnlyGuard.sendMessage({
        requestId: `req-defonly-${String(idx)}`,
        nativeSessionId: openDefOnly.data.nativeSessionId,
        text: `switch defonly ${nextModel}`,
        permissionMode: 'ask',
        modelId: nextModel,
      })
      expect(res.ok).toBe(true)
      await vi.waitFor(() => {
        expect(defaultOnlyEvents.slice(evStart).some((e) => e.type === 'turn-completed')).toBe(true)
      })
      expect(relay.records.length - hitsBefore).toBe(1)
    }
    const defOnlyTrace = fs
      .readFileSync(traceDefaultOnly, 'utf8')
      .trim()
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { setModel?: string })
      .filter((row) => typeof row.setModel === 'string')
      .map((row) => row.setModel)
    expect(defOnlyTrace).toEqual(['fable', 'default'])
    await defaultOnlyGuard.close({ nativeSessionId: openDefOnly.data.nativeSessionId, reason: 'close' })

    // 3. Full-name-only catalog -> pre-opens gate (2 upstream hits), and closes gate cleanly on confirmation failure
    const traceFull = path.join(sb.tempRootDir, 'trace-full-only.jsonl')
    let rejectModelProbe = false
    let capturedLoopbackBase = ''
    let capturedLoopbackAuth = ''
    relay.setHandler(async (_req, res, bodyText) => {
      const parsed = JSON.parse(bodyText) as { stream?: boolean; model?: string }
      if (parsed.stream === false) {
        if (rejectModelProbe) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'model not found' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_probe',
          type: 'message',
          role: 'assistant',
          model: parsed.model ?? 'claude-opus-4-6',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_ok', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`)
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })

    const fullOnlyAdapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-full-only' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: {
        ...process.env,
        HOME: sb.homeDir,
        USERPROFILE: sb.homeDir,
        CLAUDE_CONFIG_DIR: sb.claudeConfigDir,
        FAKE_CLAUDE_TRACE_FILE: traceFull,
      },
    })
    const fullGuard = createNativeChatGuard(fullOnlyAdapter, { userHome: sb.homeDir })
    cleanups.push(() => fullGuard.close({ reason: 'shutdown' }).then(() => undefined))
    const fullEvents: NativeChatGuardEvent[] = []
    fullGuard.subscribe((e) => fullEvents.push(e))

    const openFull = await fullGuard.openOrResumeSession({
      projectFolder: sb.projectFolder,
      permissionMode: 'ask',
      modelId: 'claude-sonnet-4-6',
    })
    if (!openFull.ok) throw new Error('openFull failed')
    const fullSid = openFull.data.nativeSessionId

    // Read loopback endpoint & token from trace so we can prove gate stays closed after set_model confirmation failure
    const fullTraceRows = fs
      .readFileSync(traceFull, 'utf8')
      .trim()
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { settingsLoaded?: { env?: Record<string, string> } })
      .filter((row) => Boolean(row.settingsLoaded?.env?.ANTHROPIC_BASE_URL))
    const lastLaunchEnv = fullTraceRows.at(-1)?.settingsLoaded?.env
    capturedLoopbackBase = lastLaunchEnv?.ANTHROPIC_BASE_URL ?? ''
    capturedLoopbackAuth = lastLaunchEnv?.ANTHROPIC_AUTH_TOKEN ?? ''

    // Successful switch without short alias: 1 probe request + 1 conversation request = 2 upstream hits
    const evFullOk = fullEvents.length
    const hitsBeforeFullOk = relay.records.length
    const fullSwitchOk = await fullGuard.sendMessage({
      requestId: 'req-full-switch-ok',
      nativeSessionId: fullSid,
      text: 'switch to opus full',
      permissionMode: 'ask',
      modelId: 'claude-opus-4-6',
    })
    expect(fullSwitchOk.ok).toBe(true)
    await vi.waitFor(() => {
      expect(fullEvents.slice(evFullOk).some((e) => e.type === 'turn-completed')).toBe(true)
    })
    const fullStarted = fullEvents.slice(evFullOk).find((e) => e.type === 'turn-started')
    expect(fullStarted && fullStarted.type === 'turn-started' ? fullStarted.modelId : undefined).toBe('claude-opus-4-6')
    expect(relay.records.length - hitsBeforeFullOk).toBe(2)

    // Failed confirmation: message must NOT dispatch, customer sees unavailable copy, gate is closed, and session keeps previous model
    rejectModelProbe = true
    const evBeforeFail = fullEvents.length
    const hitsBeforeFullFail = relay.records.length
    const fullSwitchFail = await fullGuard.sendMessage({
      requestId: 'req-full-switch-fail',
      nativeSessionId: fullSid,
      text: 'should not dispatch on failed switch',
      permissionMode: 'ask',
      modelId: 'claude-sonnet-4-6',
    })
    expect(fullSwitchFail.ok).toBe(false)
    if (!fullSwitchFail.ok) {
      expect(fullSwitchFail.error.customerMessage).toBe('这个型号现在用不了，请换一个')
    }
    // Only the 1 failed confirmation probe hit upstream (the actual user message was not sent)
    expect(relay.records.length - hitsBeforeFullFail).toBe(1)
    expect(JSON.parse(relay.records.at(-1)!.bodyText)).toMatchObject({
      model: 'claude-sonnet-4-6',
      max_tokens: 1,
      stream: false,
    })
    expect(fullEvents.slice(evBeforeFail).some((e) => e.type === 'turn-started' || e.type === 'turn-completed')).toBe(false)

    // Prove loopback turn gate is closed after confirmation failure
    const blockedPost = await fetch(`${capturedLoopbackBase}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${capturedLoopbackAuth}`,
      },
      body: JSON.stringify({ model: 'claude-opus-4-6', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'after fail' }] }),
    })
    expect(blockedPost.status).toBe(403)
    const blockedJson = (await blockedPost.json()) as { error?: { type?: string; code?: string } }
    expect(blockedJson.error?.type).toBe('permission_error')
    expect(blockedJson.error?.code).toBe('TURN_NOT_ACTIVE')

    // Original model ('claude-opus-4-6') continues working on the same session
    rejectModelProbe = false
    const evRecover = fullEvents.length
    const hitsBeforeRecover = relay.records.length
    const recoverSend = await fullGuard.sendMessage({
      requestId: 'req-full-recover',
      nativeSessionId: fullSid,
      text: 'continue with previous opus model',
      permissionMode: 'ask',
      modelId: 'claude-opus-4-6',
    })
    expect(recoverSend.ok).toBe(true)
    await vi.waitFor(() => {
      expect(fullEvents.slice(evRecover).some((e) => e.type === 'turn-completed')).toBe(true)
    })
    expect(relay.records.length - hitsBeforeRecover).toBe(1)
    await fullGuard.close({ nativeSessionId: fullSid, reason: 'close' })
  })

  it('2684-15: distinguishes set_model failures, closes forwarding and never exposes raw errors', async () => {
    const sb = makeSandbox()
    const gateways = vi.spyOn(loopback, 'startClaudeLoopbackGateway')
    const clients = vi.spyOn(streamClient, 'spawnClaudeStreamClient')
    cleanups.push(() => {
      gateways.mockRestore()
      clients.mockRestore()
    })
    const raw = 'private-control-detail'
    const fetchImpl = vi.fn<typeof fetch>()
    const adapter = createClaudeNativeChatAdapter({
      resolveCredentials: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'sk-ant-fake' }),
      getQuotaContext: () => ({ siteId: 'api' }),
      allowLoopbackUpstream: true,
      tempRootDir: sb.tempRootDir,
      resolveCommand: async () => ({ executable: process.execPath, argv: [sb.scriptPath] }),
      env: { ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, CLAUDE_CONFIG_DIR: sb.claudeConfigDir },
      fetchImpl,
    })
    cleanups.push(() => adapter.close({ reason: 'shutdown' }).then(() => undefined))
    const { nativeSessionId } = await adapter.openOrResumeSession({
      projectFolder: sb.projectFolder, permissionMode: 'ask', modelId: 'claude-opus-4-6',
    })
    const client: streamClient.ClaudeStreamClient | undefined = await clients.mock.results.at(-1)?.value
    const gateway: loopback.ClaudeLoopbackGateway | undefined = await gateways.mock.results.at(-1)?.value
    const gate = gateways.mock.calls.at(-1)?.[0].turnGate
    if (!client || !gateway || !gate) throw new Error('missing Claude session')
    const sendUserMessage = vi.spyOn(client, 'sendUserMessage')
    const setModel = vi.spyOn(client, 'setModel')

    for (const [reason, code, actionHint, detail = ''] of [
      ['TIMEOUT', 'NETWORK_ERROR', 'retry'],
      ['PROCESS_EXITED', 'TOOL_EXITED', 'continue'],
      ['STDIN_CLOSED', 'TOOL_EXITED', 'continue'],
      ['INSUFFICIENT_BALANCE', 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry'],
      [403, 'INSUFFICIENT_BALANCE', 'topup', 'Insufficient account balance'],
      [407, 'NETWORK_ERROR', 'retry'],
      [408, 'NETWORK_ERROR', 'retry'],
      [402, 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry'],
      [429, 'CHAT_ALLOWANCE_LIMIT', 'configure-tool', 'API key 额度已用完'],
      [403, 'SUBSCRIPTION_LIMIT', 'choose-other-payment', '订阅额度不足'],
      [404, 'MODEL_UNAVAILABLE', undefined],
    ] as const) {
      const generation = gate.getGeneration()
      if (typeof reason === 'number') {
        const error = code === 'INSUFFICIENT_BALANCE'
          ? { code: 'INSUFFICIENT_BALANCE', message: detail }
          : { message: detail + raw }
        fetchImpl.mockResolvedValueOnce(Response.json({ error }, { status: reason }))
      } else {
        setModel.mockRejectedValueOnce(new streamClient.ClaudeControlRequestError(raw, reason))
      }
      const failure = await adapter.sendMessage({
        nativeSessionId, requestId: `switch-${reason}`, permissionMode: 'ask',
        text: 'must not be sent', modelId: 'claude-sonnet-4-6',
      }).catch((error: unknown) => error)
      const message = reason === 407 ? networkAuthenticationMessage
        : code === 'MODEL_UNAVAILABLE' ? '这个型号现在用不了，请换一个' : NATIVE_CHAT_CUSTOMER_MESSAGES[code]
      expect(failure).toBeInstanceOf(NativeChatAdapterError)
      expect(failure).toMatchObject({ code, message })
      if (code === 'INSUFFICIENT_BALANCE') expect(failure).toMatchObject({ actionHint })
      const normalized = mapErrorToNativeChatError(failure)
      expect(normalized).toMatchObject({ code, customerMessage: message, retryable: actionHint === 'retry' })
      expect(normalized.actionHint).toBe(actionHint)
      expect(JSON.stringify([failure, normalized])).not.toContain(raw)
      expect(gate.getGeneration()).toBe(generation + 1)
      expect(gate.isOpen()).toBe(false)
      expect(gateway.getLastObservedFailure()).toBeUndefined()
      expect(sendUserMessage).not.toHaveBeenCalled()
    }
    expect(fetchImpl).toHaveBeenCalledTimes(7)
  })
})
