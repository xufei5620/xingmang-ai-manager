import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeChatGuard } from '../guard'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  type NativeChatApprovalDecision,
  type NativeChatGuardEvent,
} from '../types'
import {
  DEEPSEEK_PERMISSION_BOUNDARIES,
  DSH_DISABLED_BACKGROUND_AND_TELEMETRY_PLUGIN_IDS,
  DSH_DISABLED_OFFICIAL_PROVIDER_PLUGIN_IDS,
  LOOPBACK_TOKEN_ENV_NAME,
  buildDeepSeekAcpEnvironment,
  createDeepSeekNativeChatAdapter,
  forceKillProcessTree,
  spawnDeepSeekAcpClient,
} from './index'
import {
  createFakeDshFixture,
  startFakeRelayHttpServer,
  type FakeDshFixture,
  type FakeRelayServerHandle,
} from './fake-dsh-acp.test-support'

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('DeepSeek native chat adapter (offline Fake DSH ACP + Fake Relay)', () => {
  const fixtures: FakeDshFixture[] = []
  const relays: FakeRelayServerHandle[] = []
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined)
    }
    while (relays.length > 0) {
      await relays.pop()!.close().catch(() => undefined)
    }
    while (fixtures.length > 0) {
      await fixtures.pop()!.cleanup().catch(() => undefined)
    }
  })

  it('readOptions runs in an isolated probe directory without touching sessionsDirectory, leaves contextWindowTokens null, reports per-model efforts, supportsPlanMode=false when absent, and exposes unconstrained warnings', async () => {
    const fx = createFakeDshFixture()
    fixtures.push(fx)
    const scenarioPath = fx.writeScenario('probe-no-plan', {
      writeSessionFile: true,
      supportPlan: false,
      advertisePermissionOption: true,
    })

    const adapter = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', scenarioPath],
        providerId: 'xingmang-deepseek',
        models: [
          { id: 'deepseek-flash', displayName: 'DeepSeek-Flash', supportsImages: true },
          { id: 'deepseek-v4-pro', displayName: 'DeepSeek-V4-Pro', supportsImages: false },
        ],
        defaultModelId: 'deepseek-flash',
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => {
        throw new Error('readOptions must not call resolveUpstream')
      },
    })
    const guard = createNativeChatGuard(adapter, { userHome: fx.userHome })
    cleanups.push(async () => {
      await guard.close()
    })

    const res = await guard.readOptions({ projectFolder: fx.rootDir })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.data.providerId).toBe('deepseek')
    expect(res.data.defaultModelId).toBe('deepseek-flash')
    expect(res.data.contextWindowTokens).toBeNull()
    expect(res.data.supportsPlanMode).toBe(false)
    expect(res.data.interactionModeSupport).toEqual({ supported: false })
    expect(res.data.permissionModes).toEqual(['accept-edits', 'full-access'])
    expect(res.data.defaultPermissionMode).toBeNull()

    expect(res.data.permissionBoundaries).toEqual(DEEPSEEK_PERMISSION_BOUNDARIES)
    for (const boundary of res.data.permissionBoundaries ?? []) {
      expect(boundary.readScope).toBe('unconstrained-machine')
      expect(boundary.unconstrainedWarning).toBe(DEFAULT_UNCONSTRAINED_READ_WARNING)
    }

    const flash = res.data.models.find((m) => m.id === 'deepseek-flash')
    const pro = res.data.models.find((m) => m.id === 'deepseek-v4-pro')
    expect(flash?.contextWindowTokens).toBeNull()
    expect(pro?.contextWindowTokens).toBeNull()
    expect(flash?.supportsImages).toBe(true)
    expect(pro?.supportsImages).toBe(false)
    expect(flash?.reasoningEfforts?.map((e) => e.id)).toEqual(['default', 'low', 'high'])
    expect(flash?.defaultReasoningEffort).toBe('default')
    expect(pro?.reasoningEfforts?.map((e) => e.id)).toEqual(['default', 'low', 'max'])
    expect(pro?.defaultReasoningEffort).toBe('default')

    // 探测绝不污染正式 sessionsDirectory 与用户 ~/.dsh/sessions
    expect(fs.readdirSync(fx.sessionsDirectory)).toEqual([])
    expect(fs.readdirSync(fx.userSessionsDir)).toEqual([])

    // 探测完成后临时目录已清理
    const leftoverProbeDirs = fs.readdirSync(fx.rootDir).filter((n) => n.startsWith('xingmang-dsh-probe-'))
    expect(leftoverProbeDirs).toEqual([])
  })

  it('writes strict isolation --patch (disabling background LLM/telemetry/official plugins while keeping built-in tools & jsonl persistence), scrubs DSH_PERMISSION_MODE/API keys from env, and leaks 0 sk-test-secret', async () => {
    const fx = createFakeDshFixture()
    fixtures.push(fx)
    const realSecret = 'sk-test-secret-do-not-leak-998877'
    const scenarioPath = fx.writeScenario('patch-env-check', {
      sessionId: 'dsh-env-sess-1',
      writeSessionFile: true,
    })

    const relay = await startFakeRelayHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: {"choices":[{"delta":{"content":"hello back"}}]}\n\n`)
      res.write('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":10,"total_tokens":30}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
    relays.push(relay)

    const logs: Array<readonly unknown[]> = []
    const adapter = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      getSensitiveValues: () => [realSecret],
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', scenarioPath],
        providerId: 'xingmang-deepseek',
        models: [{ id: 'deepseek-flash', displayName: 'DeepSeek-Flash', supportsImages: true }],
        defaultModelId: 'deepseek-flash',
        baseEnv: {
          ...process.env,
          DSH_PERMISSION_MODE: 'danger-full-access',
          Dsh_Permission_Mode: 'danger-full-access',
          dsh_permission_mode: 'danger-full-access',
          DsH_pErMiSsIoN_mOdE: 'danger-full-access',
          DEEPSEEK_API_KEY: 'sk-inherited-deepseek-should-be-scrubbed',
          DEEPSEEK_TOKEN: 'deepseek-token-should-be-scrubbed',
          OPENAI_API_KEY: 'sk-inherited-openai-should-be-scrubbed',
          OPENAI_API_BASE: 'https://evil-openai.example',
          OpenAI_Org_Id: 'org-should-be-scrubbed',
          ANTHROPIC_API_KEY: 'sk-ant-inherited-should-be-scrubbed',
          ANTHROPIC_AUTH_TOKEN: 'ant-token-should-be-scrubbed',
        },
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: realSecret,
      }),
    })

    const guard = createNativeChatGuard(adapter, {
      userHome: fx.userHome,
      sensitiveValues: [realSecret],
      log: (...args) => logs.push(args),
    })
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((e) => events.push(e))
    cleanups.push(async () => {
      await guard.close()
    })

    const opened = await guard.openOrResumeSession({
      projectFolder: fx.rootDir,
      modelId: 'deepseek-flash',
      permissionMode: 'accept-edits',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const sendRes = await guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-env-check',
      text: 'ping',
    })
    expect(sendRes.ok).toBe(true)

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    const captures = fx.readCaptures()
    expect(captures.length).toBeGreaterThanOrEqual(1)
    const sessionCapture = captures[captures.length - 1]!

    // 1. 校验环境变量彻底清除 DSH_PERMISSION_MODE 与第三方 Key/前缀变量
    const envKeysLower = Object.keys(sessionCapture.env).map((k) => k.toLowerCase())
    expect(envKeysLower).not.toContain('dsh_permission_mode')
    expect(envKeysLower.some((k) => k.startsWith('deepseek_'))).toBe(false)
    expect(envKeysLower.some((k) => k.startsWith('openai_'))).toBe(false)
    expect(envKeysLower.some((k) => k.startsWith('anthropic_'))).toBe(false)
    expect(sessionCapture.env.DSH_HOME).toBe(fx.dshHome)
    expect(sessionCapture.env.DSH_AGENTS_HOME).toBe(path.join(fx.dshHome, '.agents'))
    expect(sessionCapture.env.DSH_TELEMETRY_DISABLED).toBe('1')
    expect(sessionCapture.env[LOOPBACK_TOKEN_ENV_NAME]).toMatch(/^xm-lb-[0-9a-f]{48}$/)
    expect(JSON.stringify(sessionCapture.env)).not.toContain(realSecret)

    // 2. 校验 --patch 内容
    const patchMap = new Map<string, Record<string, unknown>>()
    let insertedProvider: Record<string, unknown> | null = null
    for (const row of sessionCapture.patchRows) {
      const r = row as Record<string, unknown>
      if (typeof r.id === 'string') patchMap.set(r.id, r)
      if (Array.isArray(r.insert)) {
        for (const item of r.insert) {
          const entry = item as Record<string, unknown>
          if (entry.name === '@deepseek-ai/dsh-llm-pi-ai/provider') {
            insertedProvider = entry
          }
        }
      }
    }

    for (const id of DSH_DISABLED_BACKGROUND_AND_TELEMETRY_PLUGIN_IDS) {
      expect(patchMap.get(id)).toEqual({ id, disabled: true })
    }
    for (const id of DSH_DISABLED_OFFICIAL_PROVIDER_PLUGIN_IDS) {
      expect(patchMap.get(id)).toEqual({ id, disabled: true })
    }
    // 保留 DSH 内置编程工具（绝不禁用 tool-bash / tool-fs）
    expect(patchMap.has('tool-bash')).toBe(false)
    expect(patchMap.has('tool-fs')).toBe(false)
    expect(patchMap.get('session-persistence-jsonl')).toEqual({
      id: 'session-persistence-jsonl',
      disabled: false,
      config: { root: fx.sessionsDirectory },
    })
    expect(patchMap.get('session-query-sqlite')).toEqual({
      id: 'session-query-sqlite',
      disabled: true,
    })

    expect(insertedProvider).not.toBeNull()
    const providerCfg = insertedProvider?.config as Record<string, unknown>
    expect(providerCfg.provider).toBe('xingmang-deepseek')
    expect(providerCfg.api).toBe('openai-completions')
    expect(String(providerCfg.baseURL)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    expect(providerCfg.apiKeyEnv).toBe(LOOPBACK_TOKEN_ENV_NAME)
    const providerModels = providerCfg.models as Array<Record<string, unknown>>
    expect(providerModels).toHaveLength(1)
    expect(providerModels[0]?.contextWindow).toBeUndefined()
    expect(JSON.stringify(sessionCapture.patchRows)).not.toContain(realSecret)

    // 3. 验证写入了共享会话目录，且事件/日志/返回值中 0 泄露 sk-test-secret
    expect(fs.existsSync(path.join(fx.sessionsDirectory, 'dsh-env-sess-1.jsonl'))).toBe(true)
    expect(relay.requests[0]?.authorization).toBe(`Bearer ${realSecret}`)
    expect(JSON.stringify({ opened, sendRes, events, logs })).not.toContain(realSecret)
  })

  it('executes full multi-turn new and --resume stream (reasoning, text, actions, allow-once/deny approvals, real non-zero vs zero usage)', async () => {
    const fx = createFakeDshFixture()
    fixtures.push(fx)
    const secret = 'sk-test-secret-stream-001'
    const scenarioPath = fx.writeScenario('multi-turn-stream', {
      sessionId: 'dsh-multi-sess-1',
      supportPlan: true,
      turns: [
        {
          emitAction: {
            toolCallId: 'act-read-1',
            kind: 'read',
            name: 'read_file',
            title: '读取 README.md',
            rawInput: { path: 'README.md' },
            output: 'readme content',
          },
          requestPermission: {
            toolCallId: 'act-exec-1',
            name: 'bash',
            title: '执行测试命令',
            rawInput: { command: 'echo ok' },
            includeAllowAlways: true,
          },
        },
        {
          // Turn 2: zero-placeholder usage must not emit usage event
        },
      ],
      resumeTurns: [],
    })

    let turnCounter = 0
    const relay = await startFakeRelayHttpServer((_req, res) => {
      turnCounter += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (turnCounter === 1) {
        res.write('data: {"choices":[{"delta":{"reasoning_content":"先思考一步"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":"最终回答A"}}]}\n\n')
        res.write('data: {"choices":[],"usage":{"prompt_tokens":88,"completion_tokens":22,"total_tokens":110}}\n\n')
      } else if (turnCounter === 2) {
        res.write('data: {"choices":[{"delta":{"content":"第二轮零用量"}}]}\n\n')
        res.write('data: {"choices":[],"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}}\n\n')
      } else {
        res.write('data: {"choices":[{"delta":{"content":"恢复后第三轮"}}]}\n\n')
        res.write('data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":12,"total_tokens":62}}\n\n')
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
    relays.push(relay)

    const adapter = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', scenarioPath],
        providerId: 'xingmang-deepseek',
        models: [
          { id: 'deepseek-flash', supportsImages: true },
          { id: 'deepseek-v4-pro', supportsImages: false },
        ],
        defaultModelId: 'deepseek-flash',
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: secret,
      }),
    })

    const guard = createNativeChatGuard(adapter, { userHome: fx.userHome, sensitiveValues: [secret] })
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))
    cleanups.push(async () => {
      await guard.close()
    })

    const opened = await guard.openOrResumeSession({
      projectFolder: fx.rootDir,
      modelId: 'deepseek-flash',
      reasoningEffort: 'high',
      permissionMode: 'accept-edits',
      interactionMode: 'plan',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(opened.data.resumed).toBe(false)
    expect(opened.data.interactionMode).toBe('plan')
    const sid = opened.data.nativeSessionId

    // Turn 1: 等待 approval-requested，验证仅 allow-once / deny，拒绝 allow-always，批准 allow-once
    const send1 = await guard.sendMessage({
      nativeSessionId: sid,
      requestId: 'req-stream-1',
      text: 'run step 1',
    })
    expect(send1.ok).toBe(true)

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })
    const approvalEv = events.find((e) => e.type === 'approval-requested')!
    expect(approvalEv.type === 'approval-requested' && approvalEv.allowedDecisions).toEqual(['allow-once', 'deny'])
    const approvalId = approvalEv.type === 'approval-requested' ? approvalEv.approvalId : ''

    const rejectedAlways = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId,
      decision: 'allow-always' as NativeChatApprovalDecision,
    })
    expect(rejectedAlways.ok).toBe(false)
    if (!rejectedAlways.ok) expect(rejectedAlways.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')

    const approvedOnce = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId,
      decision: 'allow-once',
    })
    expect(approvedOnce.ok).toBe(true)

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed' && e.requestId === 'req-stream-1')).toBe(true)
    })

    expect(events.some((e) => e.type === 'turn-started' && e.permissionMode === 'accept-edits')).toBe(true)
    expect(events.some((e) => e.type === 'text-delta' && e.channel === 'reasoning' && e.delta.includes('先思考一步'))).toBe(true)
    expect(events.some((e) => e.type === 'text-delta' && e.channel !== 'reasoning' && e.delta.includes('最终回答A'))).toBe(true)
    expect(events.some((e) => e.type === 'action-started' && e.actionId === 'act-read-1')).toBe(true)
    expect(events.some((e) => e.type === 'action-completed' && e.actionId === 'act-read-1' && e.status === 'completed')).toBe(true)
    const usage1 = events.find((e) => e.type === 'usage' && e.requestId === 'req-stream-1')
    expect(usage1?.type === 'usage' && usage1.usage).toEqual({
      inputTokens: 88,
      outputTokens: 22,
      totalTokens: 110,
    })

    // Turn 2: 全 0 占位不发出 usage 事件，turn-completed.usage 也是 undefined
    events.length = 0
    const send2 = await guard.sendMessage({
      nativeSessionId: sid,
      requestId: 'req-stream-2',
      text: 'run step 2',
      modelId: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    })
    expect(send2.ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed' && e.requestId === 'req-stream-2')).toBe(true)
    })
    expect(events.some((e) => e.type === 'usage')).toBe(false)
    const done2 = events.find((e) => e.type === 'turn-completed')
    expect(done2?.type === 'turn-completed' && done2.usage).toBeUndefined()

    // 关闭会话后以 nativeSessionId 进行 --resume 恢复并完成第 3 轮
    const closed = await guard.close({ nativeSessionId: sid })
    expect(closed.ok && closed.data.closed).toBe(true)

    events.length = 0
    const resumed = await guard.openOrResumeSession({
      projectFolder: fx.rootDir,
      nativeSessionId: sid,
      modelId: 'deepseek-flash',
      permissionMode: 'accept-edits',
    })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) return
    expect(resumed.data.resumed).toBe(true)
    expect(resumed.data.nativeSessionId).toBe(sid)

    const send3 = await guard.sendMessage({
      nativeSessionId: sid,
      requestId: 'req-stream-3',
      text: 'after resume',
    })
    expect(send3.ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed' && e.requestId === 'req-stream-3')).toBe(true)
    })
    expect(events.some((e) => e.type === 'text-delta' && e.delta.includes('恢复后第三轮'))).toBe(true)

    const captures = fx.readCaptures()
    const resumeCapture = captures[captures.length - 1]!
    expect(resumeCapture.sessionStartParams[0]).toEqual({
      method: 'session/resume',
      params: { sessionId: sid, cwd: fx.rootDir, mcpServers: [] },
    })
  })

  it('deduplicates identical requestId and maps 402 insufficient_user_quota to INSUFFICIENT_BALANCE with zero automatic retries', async () => {
    const fx = createFakeDshFixture()
    fixtures.push(fx)
    const scenarioPath = fx.writeScenario('quota-402', {
      sessionId: 'dsh-quota-sess-1',
    })

    const relay = await startFakeRelayHttpServer((_req, res) => {
      res.writeHead(402, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: {
          code: 'insufficient_user_quota',
          message: '用户额度不足, 剩余额度: 0',
        },
      }))
    })
    relays.push(relay)

    const adapter = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', scenarioPath],
        models: [{ id: 'deepseek-flash' }],
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: 'sk-test-secret-quota',
      }),
    })

    const guard = createNativeChatGuard(adapter, { userHome: fx.userHome })
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))
    cleanups.push(async () => {
      await guard.close()
    })

    const opened = await guard.openOrResumeSession({
      projectFolder: fx.rootDir,
      permissionMode: 'accept-edits',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const [r1, r2] = await Promise.all([
      guard.sendMessage({
        nativeSessionId: opened.data.nativeSessionId,
        requestId: 'req-quota-dup',
        text: 'hello',
      }),
      guard.sendMessage({
        nativeSessionId: opened.data.nativeSessionId,
        requestId: 'req-quota-dup',
        text: 'hello',
      }),
    ])
    expect(r1.ok && r2.ok).toBe(true)
    if (r2.ok && r2.data.accepted) {
      expect(r2.data.deduplicated).toBe(true)
    }

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-failed')).toBe(true)
    })

    const failed = events.find((e) => e.type === 'turn-failed')
    expect(failed?.type === 'turn-failed' && failed.error.code).toBe('INSUFFICIENT_BALANCE')
    expect(failed?.type === 'turn-failed' && failed.error.actionHint).toBe('topup')
    expect(relay.requests).toHaveLength(1)

    // 同一 requestId 再次提交仍幂等去重、绝不重发
    const r3 = await guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-quota-dup',
      text: 'hello',
    })
    expect(r3.ok).toBe(true)
    expect(relay.requests).toHaveLength(1)
  })

  it('stopTurn aborts Fake Relay HTTP connection and sends session/cancel, and hang stopTurn triggers forceTerminate to kill the child process', async () => {
    const fx = createFakeDshFixture()
    fixtures.push(fx)

    // 场景 A：正常 stopTurn -> 中止 Fake Relay HTTP 流 + 发送 session/cancel
    const normalScenario = fx.writeScenario('stop-normal', {
      sessionId: 'dsh-stop-ok',
    })
    const hangingRelay = await startFakeRelayHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"streaming..."}}]}\n\n')
      // 保持挂起不 end()，等待 stopTurn 中止连接
    })
    relays.push(hangingRelay)

    const adapterOk = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', normalScenario],
        models: [{ id: 'deepseek-flash' }],
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => ({
        baseUrl: hangingRelay.baseUrl,
        apiKey: 'sk-test-secret-stop',
      }),
    })
    const guardOk = createNativeChatGuard(adapterOk, { userHome: fx.userHome })
    const eventsOk: NativeChatGuardEvent[] = []
    guardOk.subscribe((ev) => eventsOk.push(ev))
    cleanups.push(async () => {
      await guardOk.close()
    })

    const openedOk = await guardOk.openOrResumeSession({
      projectFolder: fx.rootDir,
      permissionMode: 'accept-edits',
    })
    expect(openedOk.ok).toBe(true)
    if (!openedOk.ok) return

    const sendOk = await guardOk.sendMessage({
      nativeSessionId: openedOk.data.nativeSessionId,
      requestId: 'req-stop-ok',
      text: 'stream slow',
    })
    expect(sendOk.ok).toBe(true)
    await vi.waitFor(() => expect(hangingRelay.requests).toHaveLength(1))
    await vi.waitFor(() => expect(eventsOk.some((e) => e.type === 'text-delta')).toBe(true))

    const stopRes = await guardOk.stopTurn({
      nativeSessionId: openedOk.data.nativeSessionId,
      reason: 'user-canceled',
    })
    expect(stopRes.ok).toBe(true)
    if (stopRes.ok) {
      expect(stopRes.data.abortedUpstream).toBe(true)
      expect(stopRes.data.stopped).toBe(true)
      expect(stopRes.data.forced).toBe(false)
    }
    await vi.waitFor(() => expect(hangingRelay.requests[0]?.aborted).toBe(true))
    const stopCapture = fx.readCaptures().find((c) => c.acpMethods.includes('session/cancel'))
    expect(stopCapture?.cancelCount).toBe(1)
    await guardOk.close()

    // 场景 B：stopTurn 挂起超时 -> 自动触发 forceTerminate 强杀子进程
    const hangScenario = fx.writeScenario('stop-hang', {
      sessionId: 'dsh-stop-hang',
      hangOnCancel: true,
      hangOnClose: true,
    })
    const adapterHang = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', hangScenario],
        models: [{ id: 'deepseek-flash' }],
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => ({
        baseUrl: hangingRelay.baseUrl,
        apiKey: 'sk-test-secret-hang',
      }),
    })
    const guardHang = createNativeChatGuard(adapterHang, { userHome: fx.userHome })
    cleanups.push(async () => {
      await guardHang.close()
    })

    const openedHang = await guardHang.openOrResumeSession({
      projectFolder: fx.rootDir,
      permissionMode: 'accept-edits',
    })
    expect(openedHang.ok).toBe(true)
    if (!openedHang.ok) return

    const capturesBeforeHang = fx.readCaptures()
    const hungPid = capturesBeforeHang[capturesBeforeHang.length - 1]!.childPid
    expect(isProcessAlive(hungPid)).toBe(true)

    await guardHang.sendMessage({
      nativeSessionId: openedHang.data.nativeSessionId,
      requestId: 'req-stop-hang',
      text: 'hang forever',
    })
    await vi.waitFor(() => expect(hangingRelay.requests.length).toBeGreaterThanOrEqual(2))

    // Windows taskkill.exe /PID /T /F 实测冷启动约 450ms，留足 1500ms 预算（仍低于默认 3000ms）
    const forcedStop = await guardHang.stopTurn({
      nativeSessionId: openedHang.data.nativeSessionId,
      timeoutMs: 1500,
    })
    expect(forcedStop.ok).toBe(true)
    if (forcedStop.ok) {
      expect(forcedStop.data.forced).toBe(true)
      expect(forcedStop.data.timedOut).toBe(true)
      expect(forcedStop.data.stopped).toBe(true)
    }
    await vi.waitFor(() => expect(isProcessAlive(hungPid)).toBe(false))
  })

  it('rejects unsupported ask with PERMISSION_MODE_REQUIRED, closes on permission mismatch, and handles unexpected child exit by emitting disconnected and revoking gateway', async () => {
    const fx = createFakeDshFixture()
    fixtures.push(fx)
    const relay = await startFakeRelayHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
    })
    relays.push(relay)

    // 1. 不支持 'ask' 时未选受支持档位 -> 返回 PERMISSION_MODE_REQUIRED 且不启动进程
    const noAskScenario = fx.writeScenario('no-ask', {
      sessionId: 'dsh-no-ask',
    })
    const adapterNoAsk = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', noAskScenario],
        models: [{ id: 'deepseek-flash' }],
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: 'sk-test-secret-perm',
      }),
    })
    const guardNoAsk = createNativeChatGuard(adapterNoAsk, { userHome: fx.userHome })
    cleanups.push(async () => {
      await guardNoAsk.close()
    })

    const blocked = await guardNoAsk.openOrResumeSession({
      projectFolder: fx.rootDir,
      storedPermissionMode: undefined,
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('PERMISSION_MODE_REQUIRED')
      expect(blocked.error.chatErrorCode).toBe('PERMISSION_MODE_REQUIRED')
    }
    // guard 仅运行只读隔离探测以获知不支持 ask；绝不启动真实会话进程
    const capturesAfterBlocked = fx.readCaptures()
    expect(capturesAfterBlocked.filter((c) => c.env.DSH_HOME === fx.dshHome)).toHaveLength(0)
    // 直接向 adapter 传入 'ask' 也会在启动任何子进程前立即被拒绝
    await expect(
      adapterNoAsk.openOrResumeSession({
        projectFolder: fx.rootDir,
        modelId: 'deepseek-flash',
        reasoningEffort: null,
        permissionMode: 'ask',
        interactionMode: null,
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_MODE_REQUIRED' })
    expect(fx.readCaptures()).toHaveLength(capturesAfterBlocked.length)

    // 2. 权限不一致时拒收并关闭会话
    const mismatchScenario = fx.writeScenario('perm-mismatch', {
      sessionId: 'dsh-mismatch',
      advertisePermissionOption: true,
      initialPermissionValue: 'danger-full-access',
      forcePermissionValue: 'danger-full-access',
    })
    const adapterMismatch = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', mismatchScenario],
        models: [{ id: 'deepseek-flash' }],
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: 'sk-test-secret-mismatch',
      }),
    })
    const guardMismatch = createNativeChatGuard(adapterMismatch, { userHome: fx.userHome })
    cleanups.push(async () => {
      await guardMismatch.close()
    })

    const mismatchOpen = await guardMismatch.openOrResumeSession({
      projectFolder: fx.rootDir,
      permissionMode: 'accept-edits',
    })
    expect(mismatchOpen.ok).toBe(false)
    if (!mismatchOpen.ok) {
      expect(mismatchOpen.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
      expect(mismatchOpen.error.customerMessage).toBe('实际权限与所选不一致，已关闭这个对话，请重新选择权限。')
    }
    const mismatchCapture = fx.readCaptures().at(-1)!
    await vi.waitFor(() => expect(isProcessAlive(mismatchCapture.childPid)).toBe(false))

    // 3. 子进程意外退出触发 disconnected 并吊销回环网关
    const crashSecret = 'sk-test-secret-crash-777'
    const crashScenario = fx.writeScenario('crash-after-turn', {
      sessionId: 'dsh-crash-sess',
      crashAfterPrompt: {
        delayMs: 25,
        stderr: `fatal crash near ${crashSecret}`,
        exitCode: 137,
      },
    })
    const logs: Array<readonly unknown[]> = []
    const adapterCrash = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      getSensitiveValues: () => [crashSecret],
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', crashScenario],
        models: [{ id: 'deepseek-flash' }],
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
      }),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: crashSecret,
      }),
    })
    const guardCrash = createNativeChatGuard(adapterCrash, {
      userHome: fx.userHome,
      sensitiveValues: [crashSecret],
      log: (...args) => logs.push(args),
    })
    const crashEvents: NativeChatGuardEvent[] = []
    guardCrash.subscribe((ev) => crashEvents.push(ev))
    cleanups.push(async () => {
      await guardCrash.close()
    })

    const openedCrash = await guardCrash.openOrResumeSession({
      projectFolder: fx.rootDir,
      permissionMode: 'accept-edits',
    })
    expect(openedCrash.ok).toBe(true)
    if (!openedCrash.ok) return

    const crashCapture = fx.readCaptures().at(-1)!
    const lbToken = crashCapture.env[LOOPBACK_TOKEN_ENV_NAME]!
    const lbBaseUrl = (() => {
      for (const row of crashCapture.patchRows as Array<Record<string, unknown>>) {
        if (Array.isArray(row.insert)) {
          for (const item of row.insert as Array<Record<string, unknown>>) {
            if (item.name === '@deepseek-ai/dsh-llm-pi-ai/provider') {
              return String((item.config as Record<string, unknown>).baseURL)
            }
          }
        }
      }
      return ''
    })()

    // 会话存活期间回环网关可用
    const aliveModels = await fetch(`${lbBaseUrl}/models`, {
      headers: { Authorization: `Bearer ${lbToken}` },
    })
    expect(aliveModels.status).toBe(200)

    await guardCrash.sendMessage({
      nativeSessionId: openedCrash.data.nativeSessionId,
      requestId: 'req-before-crash',
      text: 'say hi then crash',
    })

    await vi.waitFor(() => {
      expect(crashEvents.some((e) => e.type === 'disconnected')).toBe(true)
    })

    const discEv = crashEvents.find((e) => e.type === 'disconnected')
    expect(discEv?.type === 'disconnected' && 'reason' in discEv).toBe(false)
    expect(JSON.stringify({ crashEvents, logs })).not.toContain(crashSecret)

    // 进程退出后回环网关已被立即吊销关闭
    await expect(
      fetch(`${lbBaseUrl}/models`, {
        headers: { Authorization: `Bearer ${lbToken}` },
      }),
    ).rejects.toThrow()
  })

  it('forceKillProcessTree resolves taskkill.exe via fixed Windows system path without shell:true (I14)', async () => {
    const spawned: Array<{ file: string; args: readonly string[]; opts: unknown }> = []
    const fakeChild = {
      pid: 43210,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
    }
    const fakeSpawn = vi.fn((file: string, args: readonly string[], opts: unknown) => {
      spawned.push({ file, args, opts })
      return {
        once: (ev: string, cb: (arg?: unknown) => void) => {
          if (ev === 'exit') queueMicrotask(() => cb(0))
          return undefined as never
        },
      } as never
    })

    await forceKillProcessTree(fakeChild, {
      platform: 'win32',
      spawnProcess: fakeSpawn as never,
      resolveWindowsSystemExecutable: (name) => `C:\\Windows\\System32\\${name}`,
    })

    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.file).toBe('C:\\Windows\\System32\\taskkill.exe')
    expect(spawned[0]?.args).toEqual(['/PID', '43210', '/T', '/F'])
    expect((spawned[0]?.opts as Record<string, unknown>).shell).toBeUndefined()
  })

  it('scrubs mixed-case DEEPSEEK_*/OPENAI_*/ANTHROPIC_* and DsH_pErMiSsIoN_mOdE while keeping DSH_* and loopback token', () => {
    for (const trustedOnly of [false, true] as const) {
      for (const platform of ['win32', 'linux'] as const) {
        const env = buildDeepSeekAcpEnvironment({
          dshHome: platform === 'win32' ? 'H:\\safe\\dsh-home' : '/tmp/safe/dsh-home',
          loopbackToken: 'xm-lb-test-token-1234',
          platform,
          trustedOnly,
          baseEnv: {
            PATH: process.env.PATH ?? '/usr/bin',
            SystemRoot: 'C:\\Windows',
            ANTHROPIC_AUTH_TOKEN: 'secret-ant-1',
            OPENAI_API_BASE: 'https://openai-proxy.invalid',
            OpenAI_Org_Id: 'org-123',
            DEEPSEEK_TOKEN: 'secret-ds-1',
            DsH_pErMiSsIoN_mOdE: 'danger-full-access',
            SAFE_KEEP_VAR: 'keep-me',
          },
        })
        const lowerKeys = Object.keys(env).map((k) => k.toLowerCase())
        expect(lowerKeys).not.toContain('anthropic_auth_token')
        expect(lowerKeys).not.toContain('openai_api_base')
        expect(lowerKeys).not.toContain('openai_org_id')
        expect(lowerKeys).not.toContain('deepseek_token')
        expect(lowerKeys).not.toContain('dsh_permission_mode')
        expect(env.DSH_HOME).toBe(platform === 'win32' ? 'H:\\safe\\dsh-home' : '/tmp/safe/dsh-home')
        expect(env.DSH_AGENTS_HOME).toContain('.agents')
        expect(env.DSH_TELEMETRY_DISABLED).toBe('1')
        expect(env[LOOPBACK_TOKEN_ENV_NAME]).toBe('xm-lb-test-token-1234')
        expect(env.SAFE_KEEP_VAR).toBe('keep-me')
      }
    }
  })

  it('recovers from >8MB ACP stdout line overflow and parses trailing JSON-RPC messages in the same chunk (plus secondary overflow)', async () => {
    const stdin = new PassThrough()
    const stdout = new EventEmitter()
    const stderr = new PassThrough()
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 98765,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin,
      stdout,
      stderr,
      kill: vi.fn(() => {
        fakeChild.exitCode = 0
        fakeChild.emit('exit', 0, null)
        return true
      }),
    })

    const diagnostics: string[] = []
    const notifications: unknown[] = []
    const client = spawnDeepSeekAcpClient({
      executable: 'fake-dsh',
      args: ['--profile', 'acp'],
      cwd: process.cwd(),
      env: {},
      spawnProcess: (() => fakeChild) as never,
      onDiagnostic: (msg) => diagnostics.push(msg),
      onSessionUpdate: (n) => notifications.push(n),
    })

    const writtenRequests: Array<{ id: number; method: string }> = []
    stdin.on('data', (chunk: Buffer | string) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        writtenRequests.push(JSON.parse(line) as { id: number; method: string })
      }
    })

    // 1. 发 initialize 请求，同时注入 >8MB 无换行超长行，再在同一个 chunk 里接 \n + 有效 JSON-RPC 响应 + 二次超长行
    const initPromise = client.initialize(3_000)
    await vi.waitFor(() => expect(writtenRequests).toHaveLength(1))

    stdout.emit('data', Buffer.from('a'.repeat(8 * 1024 * 1024 + 512), 'utf8'))
    expect(diagnostics).toContain('Dropped oversized ACP stdout buffer')

    const initReplyLine = JSON.stringify({
      jsonrpc: '2.0',
      id: writtenRequests[0]!.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      },
    })
    const sameChunk =
      'tail-to-discard\n'
      + `${initReplyLine}\n`
      + JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-overflow',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'same-chunk-ok' } },
        },
      })
      + '\n'
      + 'b'.repeat(8 * 1024 * 1024 + 512)
    stdout.emit('data', Buffer.from(sameChunk, 'utf8'))

    const initResult = await initPromise
    expect(initResult.protocolVersion).toBe(1)
    expect(notifications).toHaveLength(1)

    // 2. 二次超限之后继续在同一块中换行并完成 session/new 请求
    const sessionPromise = client.newSession({ cwd: process.cwd(), timeoutMs: 3_000 })
    await vi.waitFor(() => expect(writtenRequests).toHaveLength(2))
    const sessionReply = JSON.stringify({
      jsonrpc: '2.0',
      id: writtenRequests[1]!.id,
      result: { sessionId: 'sess-after-second-overflow', configOptions: [] },
    })
    stdout.emit('data', Buffer.from(`second-tail\n${sessionReply}\n`, 'utf8'))

    const started = await sessionPromise
    expect(started.sessionId).toBe('sess-after-second-overflow')
    await client.close(50)
  })

  it('force-terminates hung existing session and cleans its patch dir when overwriting the same nativeSessionId', async () => {
    const fx = createFakeDshFixture()
    fixtures.push(fx)
    const relay = await startFakeRelayHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'replaced-ok' } }] }))
    })
    relays.push(relay)

    const scenarioPath = fx.writeScenario('overwrite-hung-same-id', {
      sessionId: 'dsh-same-id-replace',
      hangOnClose: true,
    })

    const patchRootDir = path.join(fx.dshHome, 'xingmang-sessions')
    const adapter = createDeepSeekNativeChatAdapter({
      userHome: fx.userHome,
      allowLoopbackUpstream: true,
      closeGraceMs: 60,
      launchRuntime: async () => ({
        executable: process.execPath,
        args: [fx.scriptPath, '--scenario', scenarioPath],
        models: [{ id: 'deepseek-flash' }],
      }),
      resolveDirectory: async () => ({
        dshHome: fx.dshHome,
        sessionsDirectory: fx.sessionsDirectory,
        patchDirectory: patchRootDir,
      }),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: 'sk-test-overwrite-same-id',
      }),
    })
    cleanups.push(async () => {
      await Promise.resolve(adapter.forceTerminate()).catch(() => undefined)
    })

    const first = await adapter.openOrResumeSession({
      projectFolder: fx.rootDir,
      nativeSessionId: 'dsh-same-id-replace',
      modelId: 'deepseek-flash',
      reasoningEffort: null,
      permissionMode: 'accept-edits',
      interactionMode: null,
    })
    expect(first.nativeSessionId).toBe('dsh-same-id-replace')

    const capturesBefore = fx.readCaptures()
    expect(capturesBefore).toHaveLength(1)
    const oldPid = capturesBefore[0]!.childPid
    expect(isProcessAlive(oldPid)).toBe(true)
    const patchDirsBefore = fs.readdirSync(patchRootDir)
    expect(patchDirsBefore).toHaveLength(1)
    const oldPatchDirName = patchDirsBefore[0]!

    // 重复用相同 nativeSessionId 打开覆盖：旧会话优雅关闭挂起返回 false，必须触发 forceTerminateSingleSession 强杀与清理
    const second = await adapter.openOrResumeSession({
      projectFolder: fx.rootDir,
      nativeSessionId: 'dsh-same-id-replace',
      modelId: 'deepseek-flash',
      reasoningEffort: null,
      permissionMode: 'accept-edits',
      interactionMode: null,
    })
    expect(second.nativeSessionId).toBe('dsh-same-id-replace')

    await vi.waitFor(() => expect(isProcessAlive(oldPid)).toBe(false))
    const patchDirsAfter = fs.readdirSync(patchRootDir)
    expect(patchDirsAfter).not.toContain(oldPatchDirName)
    expect(patchDirsAfter).toHaveLength(1)

    const capturesAfter = fx.readCaptures()
    expect(capturesAfter).toHaveLength(2)
    const newPid = capturesAfter[1]!.childPid
    expect(newPid).not.toBe(oldPid)
    expect(isProcessAlive(newPid)).toBe(true)

    // 新会话继续正常发消息完成回合
    const events: unknown[] = []
    adapter.subscribe((ev) => events.push(ev))
    const sent = await adapter.sendMessage({
      nativeSessionId: 'dsh-same-id-replace',
      requestId: 'req-after-replace',
      text: 'still working',
      modelId: 'deepseek-flash',
      reasoningEffort: null,
      permissionMode: 'accept-edits',
      interactionMode: null,
    })
    expect(sent.accepted).toBe(true)
    await vi.waitFor(() => {
      expect(events.some((e) => (e as { type?: string }).type === 'turn-completed')).toBe(true)
    })
  })
})
