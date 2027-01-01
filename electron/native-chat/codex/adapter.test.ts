import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeChatStream } from '../service-stream'
import { createNativeChatGuard } from '../guard'
import { createAiAssetStoreAttachmentResolver, type NativeChatAttachmentResolver } from '../attachments'
import { account, cleanUpServices, fixture as chatFixture } from '../service.test-support'
import { take } from '../service-scope'
import { DEFAULT_UNCONSTRAINED_READ_WARNING, NATIVE_CHAT_CUSTOMER_MESSAGES, type NativeChatAdapterEvent, type NativeChatGuardEvent, type NativeChatQuotaContext } from '../types'
import {
  CODEX_PERMISSION_BOUNDARIES,
  assessAppliedCodexPermission,
  createCodexNativeChatAdapter,
} from './adapter'
import type { SpawnAppServerProcess } from '../../codex-remote-process'
import { createTempWorkDir, writeFakeCodexCliScript, type FakeCodexScenario } from './fake-codex-app-server.test-support'
import * as standingApprovals from './standing-approvals'

const tempDirs: string[] = []
const openServers: http.Server[] = []

function trackTempDir(prefix: string): string {
  const dir = createTempWorkDir(prefix)
  tempDirs.push(dir)
  return dir
}

function readJsonLines(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return []
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

async function startMockResponsesUpstream(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      void handler(req, Buffer.concat(chunks).toString('utf8'), res)
    })
  })
  openServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return `http://127.0.0.1:${addr.port}/v1`
}

function makeAdapterForScenario(options: {
  scenario: FakeCodexScenario
  workspaceNotice?: string
  unfinishedAnswer?: string
  platform?: NodeJS.Platform
  userHome?: string
  codexHome?: string
  realApiKey?: string
  upstreamBaseUrl?: string
  stopTimeoutMs?: number
  closeGraceMs?: number
  resolveAttachment?: NativeChatAttachmentResolver
  getSensitiveValues?: () => readonly string[]
  getQuotaContext?: () => NativeChatQuotaContext

  askBeforeEveryWrite?: boolean
  windowsExecutionMode?: 'trusted-only' | 'same-user'
  env?: NodeJS.ProcessEnv
}) {
  const workDir = trackTempDir('xm-codex-cli-')
  const logFile = path.join(workDir, 'fake-codex.log.jsonl')
  const scriptPath = writeFakeCodexCliScript(workDir, logFile, options.scenario)
  const userHome = options.userHome ?? trackTempDir('xm-codex-user-')
  const realKey = options.realApiKey ?? 'sk-real-secret-upstream-key-999999'
  const resolveUpstream = vi.fn(async () => ({
    baseUrl: options.upstreamBaseUrl ?? 'https://api.example.com/v1',
    apiKey: realKey,
    allowLoopbackUpstream: true,
  }))

  const adapter = createCodexNativeChatAdapter({
    userHome,
    workspaceNotice: options.workspaceNotice,
    unfinishedAnswer: options.unfinishedAnswer,
    isPackaged: true,
    ...(options.platform ? { platform: options.platform, detachedProcessGroup: false } : {}),
    askBeforeEveryWrite: options.askBeforeEveryWrite,
    allowLoopbackUpstream: true,
    stopTimeoutMs: options.stopTimeoutMs ?? 500,
    closeGraceMs: options.closeGraceMs ?? 200,
    ...(options.resolveAttachment ? { resolveAttachment: options.resolveAttachment } : {}),
    ...(options.getSensitiveValues ? { getSensitiveValues: options.getSensitiveValues } : {}),
    ...(options.getQuotaContext ? { getQuotaContext: options.getQuotaContext } : {}),
    ...(options.windowsExecutionMode ? { windowsExecutionMode: options.windowsExecutionMode } : {}),
    env: {
      ...options.env,
      PATH: process.env.PATH,
      ...(options.codexHome ? { CODEX_HOME: options.codexHome } : {}),
      OPENAI_API_KEY: realKey,
    },
    resolveCommand: async () => ({
      executable: process.execPath,
      argv: [scriptPath],
    }),
    resolveUpstream,
  })

  return { adapter, logFile, userHome, realKey, resolveUpstream }
}

afterEach(async () => {
  await cleanUpServices()
  await Promise.all(
    openServers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('codex native-chat adapter + createNativeChatGuard integration', () => {
  it('readOptions exposes ask/full-access only, honest boundaries, dynamic options, and TOOL_NOT_INSTALLED on missing CLI', async () => {
    const userHome = trackTempDir('xm-codex-home-')
    const { adapter } = makeAdapterForScenario({
      userHome,
      scenario: {
        models: [
          {
            model: 'gpt-5-codex',
            displayName: 'GPT-5 Codex',
            isDefault: true,
            inputModalities: ['text', 'image'],
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low' },
              { reasoningEffort: 'high' },
              { reasoningEffort: 'xhigh' },
              { reasoningEffort: 'max' },
            ],
          },
          {
            model: 'o3-mini',
            displayName: 'o3 Mini',
            isDefault: false,
            inputModalities: ['text'],
            contextWindowTokens: 128000,
            supportedReasoningEfforts: [],
          },
        ],
        configModel: 'gpt-5-codex',
        configEffort: 'high',
      },
    })

    const guard = createNativeChatGuard(adapter)
    const optsRes = await guard.readOptions({ projectFolder: userHome })
    expect(optsRes.ok).toBe(true)
    if (!optsRes.ok) return

    expect(optsRes.data.providerId).toBe('codex')
    expect(optsRes.data.permissionModes).toEqual(['ask', 'full-access'])
    expect(optsRes.data.permissionModes).not.toContain('accept-edits')
    expect(optsRes.data.permissionModes).not.toContain('auto')
    expect(optsRes.data.defaultPermissionMode).toBe('ask')
    expect(optsRes.data.interactionModeSupport).toEqual({
      supported: true,
      modes: ['default', 'plan'],
      defaultMode: 'default',
    })
    expect(optsRes.data.supportsPlanMode).toBe(true)
    expect(optsRes.data.contextWindowTokens).toBeNull()

    expect(CODEX_PERMISSION_BOUNDARIES).toHaveLength(2)
    for (const boundary of optsRes.data.permissionBoundaries ?? []) {
      expect(boundary.readScope).toBe('unconstrained-machine')
      expect(boundary.unconstrainedWarning).toBe(DEFAULT_UNCONSTRAINED_READ_WARNING)
    }
    expect(optsRes.data.permissionBoundaries?.find((b) => b.mode === 'ask')?.readScopeDescription).toContain('不会逐条弹窗')

    const gpt5 = optsRes.data.models.find((m) => m.id === 'gpt-5-codex')
    const o3 = optsRes.data.models.find((m) => m.id === 'o3-mini')
    expect(gpt5?.supportsImages).toBe(true)
    expect(gpt5?.contextWindowTokens).toBeNull()
    expect(gpt5?.reasoningEfforts?.map((e) => e.id)).toEqual(['low', 'high', 'xhigh', 'max'])
    expect(gpt5?.reasoningEfforts?.map((e) => e.displayName)).toEqual(['低', '高', '极高', '最高'])
    expect(optsRes.data.effortOptions?.map((e) => e.displayName)).toEqual(['低', '高', '极高', '最高'])
    expect(o3?.supportsImages).toBe(false)
    expect(o3?.contextWindowTokens).toBe(128000)
    expect(o3?.supportsReasoningEffort).toBe(false)

    // Probe must NEVER write config.toml or auth.json into CODEX_HOME. The
    // directory itself has to be there, or the released Codex refuses to start.
    expect(fs.readdirSync(path.join(userHome, '.codex'))).toEqual([])
    await guard.close()

    // Missing CLI -> TOOL_NOT_INSTALLED
    const missingAdapter = createCodexNativeChatAdapter({
      resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-missing' }),
      resolveCommand: async () => {
        throw new Error('未检测到 Codex CLI')
      },
    })
    const missingGuard = createNativeChatGuard(missingAdapter)
    const missingRes = await missingGuard.readOptions()
    expect(missingRes.ok).toBe(false)
    if (!missingRes.ok) {
      expect(missingRes.error.code).toBe('TOOL_NOT_INSTALLED')
      expect(missingRes.error.actionHint).toBe('install-tool')
    }
  })

  it('runs full session + loopback HTTP SSE usage + plan/effort/resolved-image/skills + single-turn exclusion + idempotency without writing disk config', async () => {
    const projectDir = trackTempDir('xm-codex-proj-')
    const codexHome = trackTempDir('xm-codex-home-')
    const trustedAssetDir = trackTempDir('xm-codex-trusted-assets-')
    const trustedShotPath = path.join(trustedAssetDir, 'verified-shot.png')
    fs.writeFileSync(trustedShotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const fakeKey = 'sk-real-key-never-in-child-env-123456'

    const upstreamUrl = await startMockResponsesUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        'data: '
        + JSON.stringify({
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 210,
              input_tokens_details: { cached_tokens: 50 },
              output_tokens: 42,
              total_tokens: 252,
            },
          },
        })
        + '\n\n',
      )
      res.end()
    })

    const resolverSpy = vi.fn(async (att: import('../types').ChatMessageAttachmentInput) => {
      if (att.attachmentId === 'att-1') {
        return {
          kind: 'image' as const,
          mimeType: 'image/png' as const,
          localPath: trustedShotPath,
        }
      }
      return null
    })

    const { adapter, logFile } = makeAdapterForScenario({
      codexHome,
      realApiKey: fakeKey,
      upstreamBaseUrl: upstreamUrl,
      resolveAttachment: resolverSpy,
      scenario: {
        hitGatewayOnTurn: true,
        emitActionItem: true,
        skills: [
          { name: 'code-review', description: '', path: '/skills/code-review/SKILL.md', scope: 'user', enabled: true },
          { name: 'skill.helper', description: '', path: '/skills/helper/SKILL.md', scope: 'user', enabled: true },
        ],
        streamDeltas: [
          { channel: 'reasoning', delta: 'step 1' },
          { channel: 'text', delta: 'hello world' },
        ],
      },
    })

    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((evt) => events.push(evt))

    const opened = await guard.openOrResumeSession({
      projectFolder: projectDir,
      modelId: 'gpt-5',
      reasoningEffort: 'medium',
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sessionId = opened.data.nativeSessionId
    expect(opened.data.permissionMode).toBe('ask')

    const spoofedPath = path.join(projectDir, 'renderer-spoofed-shot.png')
    const sendRes = await guard.sendMessage({
      requestId: 'req-1',
      nativeSessionId: sessionId,
      text: 'inspect repo',
      interactionMode: 'plan',
      reasoningEffort: 'high',
      skillIds: ['code-review', 'skill.helper', 'code-review'],
      attachments: [
        {
          attachmentId: 'att-1',
          name: 'shot.png',
          kind: 'image',
          sizeBytes: 100,
          path: spoofedPath,
        } as unknown as import('../types').ChatMessageAttachmentInput,
      ],
    })
    expect(sendRes.ok).toBe(true)
    expect(resolverSpy).toHaveBeenCalledTimes(1)

    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn-completed')).toBe(true))

    // Idempotent replay of req-1 MUST NOT execute twice
    const replayRes = await guard.sendMessage({
      requestId: 'req-1',
      nativeSessionId: sessionId,
      text: 'inspect repo',
    })
    expect(replayRes.ok).toBe(true)
    if (replayRes.ok && replayRes.data.accepted) {
      expect(replayRes.data.deduplicated).toBe(true)
    }

    const turnStarted = events.find((e) => e.type === 'turn-started')
    expect(turnStarted && turnStarted.type === 'turn-started' ? turnStarted.permissionMode : null).toBe('ask')
    expect(events.some((e) => e.type === 'text-delta' && e.channel === 'reasoning')).toBe(true)
    expect(events.some((e) => e.type === 'text-delta' && e.delta === 'hello world')).toBe(true)
    expect(events.some((e) => e.type === 'action-started' && e.actionType === 'command')).toBe(true)
    expect(events.some((e) => e.type === 'action-completed' && e.status === 'completed')).toBe(true)

    const completed = events.find((e) => e.type === 'turn-completed')
    expect(completed).not.toHaveProperty('lastMessageOnly')
    expect(completed && completed.type === 'turn-completed' ? completed.usage : null).toEqual({
      inputTokens: 210,
      outputTokens: 42,
      totalTokens: 252,
      cacheReadTokens: 50,
    })

    const logs = readJsonLines(logFile)
    const boot = logs.find((l) => l.type === 'boot')
    expect(boot?.hasOpenAiEnv).toBe(false)
    expect(boot?.loopbackTokenPresent).toBe(true)
    expect(String(boot?.envValuesJoinedCheck)).not.toContain(fakeKey)
    expect(JSON.stringify(boot?.argv)).not.toContain(fakeKey)

    const turnStarts = logs.filter((l) => l.type === 'turn/start')
    expect(turnStarts).toHaveLength(1)
    const turnInput = (turnStarts[0]?.params as Record<string, unknown>).input as Array<Record<string, unknown>>
    expect(turnInput[0]).toEqual({
      type: 'text',
      text: '$code-review $skill.helper\n\ninspect repo',
      text_elements: [],
    })
    expect(turnInput.slice(1)).toEqual([
      { type: 'skill', name: 'code-review', path: '/skills/code-review/SKILL.md' },
      { type: 'skill', name: 'skill.helper', path: '/skills/helper/SKILL.md' },
      { type: 'localImage', path: trustedShotPath },
    ])
    expect(JSON.stringify(turnInput)).not.toContain('renderer-spoofed-shot.png')
    expect((turnStarts[0]?.params as Record<string, unknown>).collaborationMode).toEqual({
      mode: 'plan',
      settings: { model: 'gpt-5', reasoning_effort: 'high', developer_instructions: null },
    })
    expect((turnStarts[0]?.params as Record<string, unknown>).sandboxPolicy).toEqual({
      type: 'workspaceWrite',
      writableRoots: [projectDir],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    })

    // Zero disk writes to CODEX_HOME
    expect(fs.existsSync(path.join(codexHome, 'config.toml'))).toBe(false)
    expect(fs.existsSync(path.join(codexHome, 'auth.json'))).toBe(false)

    await guard.close()
  })

  it.each([
    { platform: 'win32', thread: 'start', source: {} },
    { platform: 'win32', thread: 'resume', source: { nativeSessionId: 'thr_existing' } },
    { platform: 'win32', thread: 'fork', source: { forkFromNativeSessionId: 'thr_existing' } },
    { platform: 'darwin', thread: 'start', source: {} },
    { platform: 'linux', thread: 'start', source: {} },
  ] as const)('keeps Windows text encoding advice separate from user input and settings on $platform thread/$thread', async ({ platform, thread, source }) => {
    // 假工具回报的是真实位置。换着平台跑时不替它解析链接，macOS 的临时目录要先换成真实位置。
    const projectFolder = fs.realpathSync.native(trackTempDir('xm-codex-encoding-'))
    const codexHome = trackTempDir('xm-codex-home-')
    const config = 'developer_instructions = "先说结论"\n'
    fs.writeFileSync(path.join(codexHome, 'config.toml'), config)
    fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), '用中文回答')
    const { adapter, logFile } = makeAdapterForScenario({ platform, codexHome, windowsExecutionMode: 'same-user', scenario: {} })
    const text = '新建 a.txt 和 b.txt，各写一行中文'
    const events: NativeChatAdapterEvent[] = []
    adapter.subscribe(event => events.push(event))
    try {
      const { nativeSessionId } = await adapter.openOrResumeSession({ ...source, projectFolder, modelId: 'gpt-5', permissionMode: 'ask' })
      await adapter.sendMessage({ nativeSessionId, requestId: 'write', text, permissionMode: 'ask' })
      await vi.waitFor(() => expect(events.some(event => event.type === 'turn-completed')).toBe(true))
      const logs = readJsonLines(logFile)
      const open = logs.find(line => line.type === `thread/${thread}`)?.params
      expect(open).toBeDefined()
      expect(open).not.toHaveProperty('developerInstructions')
      expect(open).not.toHaveProperty('config.developer_instructions')
      const turn = logs.find(line => line.type === 'turn/start')?.params
      expect(turn).toMatchObject({ input: [{ type: 'text', text, text_elements: [] }] })
      if (platform === 'win32') {
        expect(logs.find(line => line.type === 'initialize')?.params).toMatchObject({ capabilities: { experimentalApi: true } })
        expect(turn).toMatchObject({
          additionalContext: {
            xingmang_windows_text_files: { kind: 'application', value: expect.stringMatching(/apply_patch.*-Encoding UTF8/) },
          },
        })
      } else {
        expect(turn).not.toHaveProperty('additionalContext')
      }
      expect(JSON.stringify(events)).not.toContain('-Encoding UTF8')
      expect(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8')).toBe(config)
      expect(fs.readFileSync(path.join(codexHome, 'AGENTS.md'), 'utf8')).toBe('用中文回答')
    } finally {
      await adapter.close()
    }
  })

  it.each(['win32', 'darwin', 'linux'] as const)('keeps the shared workspace notice and an unfinished answer in application context on %s', async platform => {
    const workspaceNotice = '测试用共用目录说明'
    const unfinishedAnswer = '测试用没写完的回答'
    const projectFolder = fs.realpathSync.native(trackTempDir('xm-codex-shared-'))
    const { adapter, logFile } = makeAdapterForScenario({ platform, workspaceNotice, unfinishedAnswer, windowsExecutionMode: 'same-user', scenario: {} })
    const text = '新建一份报告'
    try {
      const { nativeSessionId } = await adapter.openOrResumeSession({ projectFolder, modelId: 'gpt-5', permissionMode: 'ask' })
      await adapter.sendMessage({ nativeSessionId, requestId: 'write', text, permissionMode: 'ask' })
      const logs = readJsonLines(logFile)
      const turn = logs.find(line => line.type === 'turn/start')?.params
      expect(turn).toMatchObject({
        input: [{ type: 'text', text, text_elements: [] }],
        additionalContext: {
          xingmang_shared_workspace: { kind: 'application', value: workspaceNotice },
          xingmang_unfinished_answer: { kind: 'application', value: unfinishedAnswer },
        },
      })
      expect(JSON.stringify(turn).includes('-Encoding UTF8')).toBe(platform === 'win32')
      expect(JSON.stringify(logs.filter(line => line.type !== 'turn/start'))).not.toContain(workspaceNotice)
    } finally {
      await adapter.close()
    }
  })

  describe('skills chosen for a message', () => {
    const report = { name: '周报整理', description: '', path: '/skills/weekly/SKILL.md', scope: 'user', enabled: true }

    async function openWith(skills: ReadonlyArray<Record<string, unknown>> | null, more: { readonly holdSkills?: boolean } = {}) {
      const projectDir = trackTempDir('xm-codex-skills-')
      const { adapter, logFile } = makeAdapterForScenario({
        scenario: { skills, ...more, streamDeltas: [{ channel: 'text', delta: 'done' }] },
      })
      const guard = createNativeChatGuard(adapter)
      const opened = await guard.openOrResumeSession({ projectFolder: projectDir, modelId: 'gpt-5', permissionMode: 'ask' })
      if (!opened.ok) throw new Error('not opened')
      return {
        guard, projectDir, nativeSessionId: opened.data.nativeSessionId,
        send: (requestId: string, skillIds: readonly string[], text = '整理这一周', signal?: AbortSignal) =>
          guard.sendMessage({ requestId, nativeSessionId: opened.data.nativeSessionId, text, skillIds, ...(signal ? { signal } : {}) }),
        logged: (type: string) => readJsonLines(logFile).filter((line) => line.type === type).map((line) => line.params as Record<string, unknown>),
      }
    }

    it('asks Codex itself where the skill is, for the folder of this conversation, and sends exactly that one', async () => {
      const ownCopy = { ...report, path: '/project/.codex/skills/weekly/SKILL.md', scope: 'repo' }
      const { guard, projectDir, send, logged } = await openWith([ownCopy, report, { ...report, name: 'PDF 处理', path: '/skills/pdf/SKILL.md' }])
      expect(await send('first', ['周报整理', 'PDF 处理'])).toMatchObject({ ok: true, data: { accepted: true } })
      expect(logged('skills/list')).toEqual([{ cwds: [projectDir], forceReload: true }])
      expect(logged('turn/start')[0]?.input).toEqual([
        // A name with a space in it cannot be mentioned in the text. The item alone is enough.
        { type: 'text', text: '$周报整理\n\n整理这一周', text_elements: [] },
        { type: 'skill', name: '周报整理', path: '/skills/weekly/SKILL.md' },
        { type: 'skill', name: 'PDF 处理', path: '/skills/pdf/SKILL.md' },
      ])
      await guard.close()
    })

    it('writes its line in front of the words, whatever the customer wrote, so that it can be taken off again', async () => {
      const { guard, send, logged } = await openWith([report])
      const own = '$周报整理\n\n整理这一周'
      expect(await send('first', ['周报整理'], own)).toMatchObject({ ok: true })
      expect(logged('turn/start')[0]?.input).toMatchObject([{ type: 'text', text: `$周报整理\n\n${own}` }, { type: 'skill' }])
      await guard.close()
    })

    it('says that nothing is running, not that the answer broke off, when it is stopped while it looks the skills up', async () => {
      const { guard, nativeSessionId, send, logged } = await openWith([report], { holdSkills: true })
      const controller = new AbortController()
      const sent = send('first', ['周报整理'], undefined, controller.signal)
      await vi.waitFor(() => expect(logged('skills/list')).toHaveLength(1), { timeout: 5000, interval: 10 })
      void guard.stopTurn({ nativeSessionId, requestId: 'first' })
      controller.abort()
      expect(await sent).toMatchObject({ ok: false, error: { code: 'TURN_NOT_RUNNING' } })
      expect(logged('turn/start')).toEqual([])
      await guard.close()
    })

    it.each([
      ['removed or renamed', []],
      ['turned off', [{ ...report, enabled: false }]],
      ['listed without a place', [{ ...report, path: '' }]],
      ['only one that came with the folder', [{ ...report, scope: 'repo' }]],
      ['not listed by this version', null],
    ])('sends nothing when the skill is %s, and says so', async (_, skills) => {
      const { guard, send, logged } = await openWith(skills)
      expect(await send('first', ['周报整理'])).toMatchObject({ ok: false, error: { code: 'SKILL_UNAVAILABLE' } })
      expect(logged('turn/start')).toEqual([])
      await guard.close()
    })

    it('does not ask for the list when no skill was chosen', async () => {
      const { guard, send, logged } = await openWith([report])
      expect(await send('first', [])).toMatchObject({ ok: true })
      expect([logged('skills/list'), logged('turn/start')[0]?.input]).toEqual([[], [{ type: 'text', text: '整理这一周', text_elements: [] }]])
      await guard.close()
    })
  })

  it('aligns modelProviderName automatically on thread/resume after -32600 provider mismatch', async () => {
    const projectDir = trackTempDir('xm-codex-resume-')
    const { adapter, logFile } = makeAdapterForScenario({
      scenario: {
        resumeExpectedProvider: 'legacy-relay',
      },
    })
    const guard = createNativeChatGuard(adapter)
    const opts = await guard.readOptions({ projectFolder: projectDir })
    expect(opts.ok).toBe(true)

    const resumed = await guard.openOrResumeSession({
      projectFolder: projectDir,
      permissionMode: 'ask',
      nativeSessionId: 'thr_existing_99',
    })
    expect(resumed.ok).toBe(true)
    if (resumed.ok) {
      expect(resumed.data.resumed).toBe(true)
      expect(resumed.data.nativeSessionId).toBe('thr_existing_99')
    }

    const resumeBoots = readJsonLines(logFile).filter((l) => l.type === 'boot').slice(1)
    expect(resumeBoots).toHaveLength(2)
    expect(resumeBoots[0]?.activeModelProvider).toBe('XingmangAI')
    expect(resumeBoots[1]?.activeModelProvider).toBe('legacy-relay')

    await guard.close()
  })

  describe('threads held by another writer', () => {
    const source = '019acd7a-30aa-7b67-b031-9efb62c13910'
    const busy = 'thread ' + source + ' already has an active writer'
    const settings = { permissionMode: 'ask', modelId: 'o3-text', reasoningEffort: 'high' } as const

    function requests(logFile: string) {
      return readJsonLines(logFile).filter((line) => /^(thread|turn)\//.test(String(line.type)))
    }

    it.each([busy, 'resume: ' + busy.toUpperCase() + ' (model_provider "legacy-relay")'])(
      'reports the writer on resume without provider recovery and redacts the diagnostic for %s',
      async (message) => {
        const projectFolder = trackTempDir('xm-codex-busy-')
        const marker = 'private-writer-marker'
        const { adapter, logFile, resolveUpstream } = makeAdapterForScenario({
          scenario: { resumeError: { code: -32600, message: message + ' ' + marker } },
        })
        const log = vi.fn()
        const guard = createNativeChatGuard(adapter, { log, sensitiveValues: [marker] })
        try {
          const result = await guard.openOrResumeSession({ projectFolder, permissionMode: 'ask', nativeSessionId: source })
          expect(result).toMatchObject({ ok: false, error: { code: 'CONVERSATION_IN_USE', retryable: true } })
          expect(JSON.stringify(result)).not.toMatch(/active writer|private-writer-marker/i)
          const diagnostic = log.mock.calls.find(([, event]) => event === 'native-chat.open-session.failed')?.[2]
          expect(diagnostic).toContain(message)
          expect(diagnostic).not.toContain(marker)
          expect(requests(logFile).map((line) => line.type)).toEqual(['thread/resume'])
          expect(resolveUpstream).not.toHaveBeenCalled()
        } finally {
          await guard.close()
        }
      },
    )

    it.each([
      { code: -32603, message: busy },
      { code: -32600, message: 'thread another already has an active writer' },
      { code: -32600, message: 'thread already has an active writer' },
      { code: -32600, message: busy + 's' },
    ])('leaves other resume failures unchanged for $code / $message', async (resumeError) => {
      const projectFolder = trackTempDir('xm-codex-resume-')
      const { adapter, logFile } = makeAdapterForScenario({ scenario: { resumeError } })
      try {
        await expect(adapter.openOrResumeSession({ ...settings, projectFolder, nativeSessionId: source }))
          .rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_FAILED', retryable: false })
        expect(requests(logFile).map((line) => line.type)).toEqual(
          resumeError.code === -32600 ? ['thread/resume', 'thread/list'] : ['thread/resume'],
        )
      } finally {
        await adapter.close()
      }
    })

    it('forks only on request, carries the model and permission settings and resumes both ids after release', async () => {
      const projectFolder = trackTempDir('xm-codex-fork-')
      const { adapter, logFile, resolveUpstream } = makeAdapterForScenario({
        scenario: { resumeError: { code: -32600, message: busy } },
      })
      try {
        const input = { ...settings, projectFolder }
        await expect(adapter.openOrResumeSession({ ...input, nativeSessionId: source }))
          .rejects.toMatchObject({ code: 'CONVERSATION_IN_USE', message: busy, retryable: true })
        const copy = await adapter.openOrResumeSession({ ...input, forkFromNativeSessionId: source })
        expect(copy).toMatchObject({ ...input, resumed: false, nativeSessionId: 'thr_fork' })
        const calls = requests(logFile)
        expect(calls.map((line) => line.type)).toEqual(['thread/resume', 'thread/fork'])
        expect(calls[1]?.params).toEqual({
          threadId: source, model: settings.modelId, approvalPolicy: 'on-request', approvalsReviewer: 'user',
          sandbox: 'workspace-write', config: expect.objectContaining({ 'features.goals': false }),
          cwd: projectFolder, excludeTurns: true, deferGoalContinuation: true,
        })
        await adapter.close()
        writeFakeCodexCliScript(path.dirname(logFile), logFile, {})
        for (const nativeSessionId of [source, copy.nativeSessionId]) {
          expect(await adapter.openOrResumeSession({ ...input, nativeSessionId }))
            .toMatchObject({ nativeSessionId, resumed: true })
        }
        expect(requests(logFile).slice(2)).toMatchObject([
          { type: 'thread/resume', params: { threadId: source } },
          { type: 'thread/resume', params: { threadId: copy.nativeSessionId } },
        ])
        expect(resolveUpstream).not.toHaveBeenCalled()
      } finally {
        await adapter.close()
      }
    })

    it('keeps the strict read-only policy and disables hooks when forking', async () => {
      const projectFolder = trackTempDir('xm-codex-fork-')
      const { adapter, logFile } = makeAdapterForScenario({
        askBeforeEveryWrite: true,
        scenario: { openOverridePermission: { sandbox: { type: 'readOnly', networkAccess: false } } },
      })
      // A temporary project may live below the developer's real home and inherit its rules.
      const approvals = vi.spyOn(standingApprovals, 'hasStandingCodexApprovals').mockReturnValue(false)
      try {
        const result = await adapter.openOrResumeSession({ ...settings, projectFolder, forkFromNativeSessionId: source })
        expect(approvals).toHaveBeenCalledOnce()
        expect(result).toMatchObject({ nativeSessionId: 'thr_fork', permissionMode: 'ask' })
        expect(requests(logFile)).toMatchObject([{ type: 'thread/fork', params: {
          approvalPolicy: process.platform === 'win32' ? 'untrusted' : 'on-request',
          sandbox: 'read-only', config: { 'features.hooks': false, 'agents.enabled': false },
        } }])
      } finally {
        approvals.mockRestore()
        await adapter.close()
      }
    })

    it('accepts a new id without source metadata but refuses a previously issued id', async () => {
      const projectFolder = trackTempDir('xm-codex-fork-')
      const { adapter, logFile } = makeAdapterForScenario({ scenario: { forkedFromId: null } })
      const input = { ...settings, projectFolder, forkFromNativeSessionId: source }
      try {
        const copy = await adapter.openOrResumeSession(input)
        expect(copy).toMatchObject({ nativeSessionId: 'thr_fork', resumed: false })
        await adapter.close({ nativeSessionId: copy.nativeSessionId })
        await expect(adapter.openOrResumeSession(input)).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_FAILED' })
        expect(requests(logFile).map((line) => line.type)).toEqual(['thread/fork', 'thread/fork'])
      } finally {
        await adapter.close()
      }
    })

    it.each([
      { name: 'no id', scenario: { forkThreadId: null }, code: 'PROVIDER_RESPONSE_FAILED' },
      { name: 'blank id', scenario: { forkThreadId: '  ' }, code: 'PROVIDER_RESPONSE_FAILED' },
      { name: 'original id', scenario: { forkThreadId: source }, code: 'PROVIDER_RESPONSE_FAILED' },
      { name: 'wrong parent', scenario: { forkedFromId: 'another' }, code: 'PROVIDER_RESPONSE_FAILED' },
      { name: 'missing folder', scenario: { resumeCwd: null }, code: 'INVALID_INPUT' },
      { name: 'wrong folder', scenario: { resumeCwd: os.tmpdir() }, code: 'INVALID_INPUT' },
      { name: 'elevated access', scenario: { openOverridePermission: { approvalPolicy: 'never' } }, code: 'PERMISSION_MODE_UNSUPPORTED' },
      { name: 'writer error on fork', scenario: { forkError: { code: -32600, message: busy } }, code: 'PROVIDER_RESPONSE_FAILED' },
      { name: 'provider mismatch', scenario: { resumeExpectedProvider: 'legacy-relay' }, code: 'TOOL_NOT_CONFIGURED' },
    ])('rejects a fork with $name without retry or empty thread', async ({ scenario, code }) => {
      const projectFolder = trackTempDir('xm-codex-fork-')
      const { adapter, logFile, resolveUpstream } = makeAdapterForScenario({ scenario })
      try {
        await expect(adapter.openOrResumeSession({ ...settings, projectFolder, forkFromNativeSessionId: source }))
          .rejects.toMatchObject({ code })
        expect(requests(logFile).map((line) => line.type)).toEqual(['thread/fork'])
        expect(resolveUpstream).not.toHaveBeenCalled()
      } finally {
        await adapter.close()
      }
    })

    it('rejects an empty or ambiguous fork before opening a thread', async () => {
      const projectFolder = trackTempDir('xm-codex-fork-')
      const { adapter, logFile } = makeAdapterForScenario({ scenario: {} })
      try {
        for (const ids of [{ forkFromNativeSessionId: ' ' }, { forkFromNativeSessionId: source, nativeSessionId: source }]) {
          await expect(adapter.openOrResumeSession({ ...settings, projectFolder, ...ids }))
            .rejects.toMatchObject({ code: 'INVALID_INPUT' })
        }
        expect(readJsonLines(logFile)).toEqual([])
      } finally {
        await adapter.close()
      }
    })
  })

  it('says exactly which folder and files a request is about, below the home directory too, but no secrets', async () => {
    const userHome = trackTempDir('xm-codex-home-')
    const projectDir = path.join(userHome, 'project')
    fs.mkdirSync(projectDir)
    const file = path.join(projectDir, 'made.txt')
    const { adapter, realKey } = makeAdapterForScenario({
      userHome,
      scenario: {
        approvalSequence: [
          {
            method: 'item/commandExecution/requestApproval',
            params: { itemId: 'c1', command: `echo sk-real-secret-upstream-key-999999 > ${file}`, cwd: projectDir },
          },
          {
            method: 'item/fileChange/requestApproval', params: { itemId: 'f1', reason: null },
            notificationsBefore: [{
              method: 'item/started',
              params: { item: { type: 'fileChange', id: 'f1', status: 'inProgress', startedAtMs: 1, completedAtMs: null, changes: [{ path: file, kind: { type: 'add' }, diff: 'the contents, sk-real-secret-upstream-key-999999' }] } },
            }],
          },
        ],
      },
    })
    const guard = createNativeChatGuard(adapter)
    const approvals: Array<Extract<NativeChatGuardEvent, { type: 'approval-requested' }>> = []
    guard.subscribe((event) => { if (event.type === 'approval-requested') approvals.push(event) })
    const opened = await guard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    if (!opened.ok) throw new Error(opened.error.code)
    const { nativeSessionId } = opened.data
    await guard.sendMessage({ requestId: 'req-paths', nativeSessionId, text: 'write it' })
    await vi.waitFor(() => expect(approvals).toHaveLength(1))
    expect(approvals[0]).toMatchObject({ actionId: 'c1', arguments: { cwd: projectDir } })
    expect(JSON.stringify(approvals)).not.toContain(realKey)
    await guard.respondApproval({ nativeSessionId, approvalId: approvals[0]!.approvalId, decision: 'deny' })
    await vi.waitFor(() => expect(approvals).toHaveLength(2))
    expect(approvals[1]).toMatchObject({ actionId: 'f1', arguments: { changes: [{ path: file, kind: { type: 'add' } }] } })
    expect(JSON.stringify(approvals[1])).toContain('the contents')
    expect(JSON.stringify(approvals[1])).not.toContain(realKey)
    await guard.respondApproval({ nativeSessionId, approvalId: approvals[1]!.approvalId, decision: 'deny' })
    await guard.close()
  })

  it('gives Codex nothing inherited that could load foreign code when this app may be elevated', async () => {
    // Each of these makes some interpreter Codex may start run a file of the caller's choosing.
    const env = { PYTHONPATH: 'planted-python', PERL5OPT: 'planted-perl', RUBYOPT: 'planted-ruby', GIT_ASKPASS: 'planted-git', BROWSER: 'planted-browser' }
    for (const windowsExecutionMode of ['trusted-only', undefined] as const) {
      const { adapter, logFile } = makeAdapterForScenario({ scenario: {}, env, ...(windowsExecutionMode ? { windowsExecutionMode } : {}) })
      await adapter.readOptions({})
      const { nativeSessionId } = await adapter.openOrResumeSession({
        projectFolder: trackTempDir('xm-codex-env-'), permissionMode: 'ask',
      })
      const boots = readJsonLines(logFile).filter((line) => line.type === 'boot')
      expect(boots.length).toBeGreaterThanOrEqual(2)
      expect(JSON.stringify(boots)).not.toContain('planted-')
      await adapter.forceTerminate({ nativeSessionId })
    }
  })

  it('leaves the real reason in the log when Codex cannot be read, and only our wording for the customer', async () => {
    const log = vi.fn()
    const silent = path.join(trackTempDir('xm-codex-silent-'), 'silent.cjs')
    fs.writeFileSync(silent, 'setInterval(() => {}, 1000)')
    const adapter = createCodexNativeChatAdapter({
      userHome: trackTempDir('xm-codex-user-'), isPackaged: true, detachedProcessGroup: false,
      resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-unread' }),
      resolveCommand: async () => ({ executable: process.execPath, argv: [silent] }),
      initTimeoutMs: 300, closeGraceMs: 200,
    })
    const guard = createNativeChatGuard(adapter, { log })
    expect(await guard.readOptions()).toMatchObject({
      ok: false, error: { customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE },
    })
    expect(log).toHaveBeenCalledWith('error', 'native-chat.read-options.failed', 'Codex 未响应（initialize）')
    await guard.close()
  })

  it('gives starting Codex and reading its models one shared time limit', async () => {
    const slow = path.join(trackTempDir('xm-codex-slow-'), 'slow.cjs')
    // Answers the start late, then never answers the model list.
    fs.writeFileSync(slow, `
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method } = JSON.parse(line)
        if (method === 'initialize') setTimeout(() => console.log(JSON.stringify({ id, result: {} })), 900)
      })
    `)
    const steps: string[] = []
    const adapter = createCodexNativeChatAdapter({
      userHome: trackTempDir('xm-codex-user-'), isPackaged: true, detachedProcessGroup: false,
      resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-unread' }),
      resolveCommand: async () => ({ executable: process.execPath, argv: [slow] }),
      initTimeoutMs: 3_000, closeGraceMs: 200,
      onTiming: (step, ms) => { if (step === 'launch') steps.push(`${step}:${ms >= 900}`) },
    })
    const startedAt = performance.now()
    await expect(adapter.readOptions({})).rejects.toThrow('model/list')
    expect(steps).toEqual(['launch:true'])
    // Two limits in a row would take at least 3,900 ms.
    expect(performance.now() - startedAt).toBeLessThan(3_800)
  })

  it.each(['accountSwitched', 'close', 'forceTerminate'] as const)('ends a model read that is still on its way (%s)', async (how) => {
    const silentDirectory = trackTempDir('xm-codex-silent-')
    const silent = path.join(silentDirectory, 'silent.cjs')
    const started = path.join(silentDirectory, 'started')
    fs.writeFileSync(silent, `require('node:fs').writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => {}, 1000)`)
    const adapter = createCodexNativeChatAdapter({
      userHome: trackTempDir('xm-codex-user-'), isPackaged: true, detachedProcessGroup: false,
      resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-unread' }),
      resolveCommand: async () => ({ executable: process.execPath, argv: [silent] }),
      initTimeoutMs: 25_000, closeGraceMs: 200,
    })
    const reading = expect(adapter.readOptions({})).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    await vi.waitFor(() => expect(fs.readFileSync(started, 'utf8')).toMatch(/^\d+$/), { timeout: 10_000 })
    const pid = Number(fs.readFileSync(started, 'utf8'))
    await adapter[how]!()
    await reading
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it('creates the Codex directory when it is missing, and leaves it empty', async () => {
    const codexHome = path.join(trackTempDir('xm-codex-first-'), '.codex')
    const { adapter } = makeAdapterForScenario({ codexHome, scenario: {} })
    await adapter.readOptions({})
    expect(fs.readdirSync(codexHome)).toEqual([])
    await adapter.close?.()
  })

  it('handles all 6 approval request methods with allow-once / deny only and rejects allow-always', async () => {
    const projectDir = trackTempDir('xm-codex-appr-')
    const { adapter, logFile } = makeAdapterForScenario({
      scenario: {
        approvalSequence: [
          { method: 'item/commandExecution/requestApproval', params: { itemId: 'c1', command: 'ls' } },
          { method: 'item/fileChange/requestApproval', params: { itemId: 'f1', reason: 'edit file' } },
          { method: 'execCommandApproval', params: { callId: 'e1', command: ['git', 'status'] } },
          { method: 'applyPatchApproval', params: { callId: 'p1' } },
          {
            method: 'item/permissions/requestApproval',
            params: {
              itemId: 'perm1',
              permissions: {
                network: { enabled: true },
                fileSystem: { read: [path.join(os.tmpdir(), 'outside.txt')], write: null },
              },
            },
          },
          { method: 'mcpServer/elicitation/request', params: { serverName: 'demo-mcp', message: 'Run MCP tool?' } },
        ],
      },
    })

    const guard = createNativeChatGuard(adapter)
    const approvalEvents: Array<Extract<NativeChatGuardEvent, { type: 'approval-requested' }>> = []
    let turnCompleted = false
    guard.subscribe((evt) => {
      if (evt.type === 'approval-requested') approvalEvents.push(evt)
      if (evt.type === 'turn-completed') turnCompleted = true
    })

    const opened = await guard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    await guard.sendMessage({ requestId: 'req-appr', nativeSessionId: sid, text: 'run approvals' })

    const expectedDecisions = ['allow-once', 'deny', 'allow-once', 'deny', 'allow-once', 'allow-once'] as const
    for (let i = 0; i < expectedDecisions.length; i += 1) {
      await vi.waitFor(() => expect(approvalEvents.length).toBeGreaterThanOrEqual(i + 1))
      const evt = approvalEvents[i]!
      expect(evt.allowedDecisions).toEqual(['allow-once', 'deny'])

      if (i === 0) {
        // Must strictly forbid allow-always
        const alwaysRes = await guard.respondApproval({
          nativeSessionId: sid,
          approvalId: evt.approvalId,
          decision: 'allow-always' as unknown as 'allow-once',
        })
        expect(alwaysRes.ok).toBe(false)
        if (!alwaysRes.ok) expect(alwaysRes.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
      }

      const ansRes = await guard.respondApproval({
        nativeSessionId: sid,
        approvalId: evt.approvalId,
        decision: expectedDecisions[i]!,
      })
      expect(ansRes.ok).toBe(true)
    }

    await vi.waitFor(() => expect(turnCompleted).toBe(true))

    const replies = readJsonLines(logFile).filter((l) => l.type === 'approval-reply')
    expect(replies).toHaveLength(6)
    expect(replies[0]?.reply).toEqual({ decision: 'accept' })
    expect(replies[1]?.reply).toEqual({ decision: 'decline' })
    expect(replies[2]?.reply).toEqual({ decision: 'approved' })
    expect(replies[3]?.reply).toEqual({ decision: 'denied' })
    expect(replies[4]?.reply).toMatchObject({ scope: 'turn', permissions: { network: { enabled: true } } })
    expect(JSON.stringify(replies[4]?.reply)).not.toContain('session')
    expect(replies[5]?.reply).toEqual({ action: 'accept', content: null, _meta: null })

    await guard.close()
  })

  it('enforces single-turn exclusion, stopTurn interrupt, stopTurn timeout force-kill, and accountSwitched gateway abort', async () => {
    const projectDir = trackTempDir('xm-codex-stop-')
    let arrive: (request: { closed: Promise<void> }) => void = () => undefined
    const firstUpstreamRequest = new Promise<{ closed: Promise<void> }>((resolve) => { arrive = resolve })
    const slowUpstream = await startMockResponsesUpstream((_req, _body, res) => {
      // Hold open intentionally until gateway aborts
      arrive({ closed: new Promise<void>((resolve) => { res.once('close', () => resolve()) }) })
    })

    const { adapter } = makeAdapterForScenario({
      upstreamBaseUrl: slowUpstream,
      stopTimeoutMs: 120,
      closeGraceMs: 80,
      scenario: {
        hitGatewayOnTurn: true,
        hangInterrupt: true,
        ignoreSigterm: true,
      },
    })

    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    const first = await guard.sendMessage({ requestId: 'req-hang-1', nativeSessionId: sid, text: 'hang' })
    expect(first.ok).toBe(true)

    // Second send while running -> TURN_ALREADY_RUNNING
    const second = await guard.sendMessage({ requestId: 'req-hang-2', nativeSessionId: sid, text: 'overlap' })
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.data.accepted).toBe(false)
      if (!second.data.accepted) {
        expect(second.data.code).toBe('TURN_ALREADY_RUNNING')
      }
    }

    // accountSwitched aborts gateway upstream immediately and force-terminates child ignoring SIGTERM
    const upstreamRequest = await firstUpstreamRequest
    const switched = await guard.accountSwitched({ timeoutMs: 250 })
    expect(switched.closedSessionIds).toContain(sid)
    expect(switched.unclosedSessionIds).toEqual([])
    // 看上游那头断没断，不看假 Codex 的日志：它不理会退出信号，80 毫秒后就被强行结束，机器慢时来不及写那一行。
    await upstreamRequest.closed

    // New send on old sessionId blocked with ACCOUNT_SWITCHED
    const staleSend = await guard.sendMessage({ requestId: 'req-after-switch', nativeSessionId: sid, text: 'hi' })
    expect(staleSend.ok).toBe(false)
    if (!staleSend.ok) expect(staleSend.error.code).toBe('ACCOUNT_SWITCHED')

    // Clean stopTurn interrupt (no timeout, process stays healthy)
    const cleanStopObj = makeAdapterForScenario({
      upstreamBaseUrl: slowUpstream,
      stopTimeoutMs: 500,
      closeGraceMs: 200,
      scenario: { hitGatewayOnTurn: true, hangInterrupt: false },
    })
    const cleanGuard = createNativeChatGuard(cleanStopObj.adapter)
    const cleanOpen = await cleanGuard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(cleanOpen.ok).toBe(true)
    if (!cleanOpen.ok) return
    await cleanGuard.sendMessage({ requestId: 'req-stop-clean', nativeSessionId: cleanOpen.data.nativeSessionId, text: 'wait' })
    const cleanStopRes = await cleanGuard.stopTurn({ nativeSessionId: cleanOpen.data.nativeSessionId, timeoutMs: 800 })
    expect(cleanStopRes.ok).toBe(true)
    if (cleanStopRes.ok) {
      expect(cleanStopRes.data.abortedUpstream).toBe(true)
      expect(cleanStopRes.data.stopped).toBe(true)
      expect(cleanStopRes.data.forced).toBe(false)
    }
    await cleanGuard.close()

    // Test stopTurn timeout escalation separately
    const stopObj = makeAdapterForScenario({
      upstreamBaseUrl: slowUpstream,
      stopTimeoutMs: 100,
      closeGraceMs: 80,
      scenario: { hitGatewayOnTurn: true, hangInterrupt: true, ignoreSigterm: true },
    })
    const stopGuard = createNativeChatGuard(stopObj.adapter)
    const stopOpen = await stopGuard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(stopOpen.ok).toBe(true)
    if (!stopOpen.ok) return
    await stopGuard.sendMessage({ requestId: 'req-stop-timeout', nativeSessionId: stopOpen.data.nativeSessionId, text: 'hang' })
    const stopRes = await stopGuard.stopTurn({ nativeSessionId: stopOpen.data.nativeSessionId, timeoutMs: 80 })
    expect(stopRes.ok).toBe(true)
    if (stopRes.ok) {
      expect(stopRes.data.forced).toBe(true)
      expect(stopRes.data.timedOut).toBe(true)
      expect(stopRes.data.stopped).toBe(true)
    }
    await stopGuard.close()

    // Direct forceTerminate closes active session, aborts gateway, and kills underlying process
    const forceCloseObj = makeAdapterForScenario({
      upstreamBaseUrl: slowUpstream,
      closeGraceMs: 500,
      scenario: { hitGatewayOnTurn: true, hangInterrupt: true, ignoreSigterm: true },
    })
    const forceOpened = await forceCloseObj.adapter.openOrResumeSession({
      projectFolder: projectDir,
      modelId: 'gpt-5',
      permissionMode: 'full-access',
    })
    await forceCloseObj.adapter.sendMessage({
      requestId: 'req-force-direct',
      nativeSessionId: forceOpened.nativeSessionId,
      text: 'running',
      modelId: 'gpt-5',
      permissionMode: 'full-access',
    })
    await forceCloseObj.adapter.forceTerminate({ nativeSessionId: forceOpened.nativeSessionId })
    await expect(
      forceCloseObj.adapter.sendMessage({
        requestId: 'req-after-force',
        nativeSessionId: forceOpened.nativeSessionId,
        text: 'should fail',
        permissionMode: 'full-access',
      }),
    ).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' })
  })

  it('rejects fail-closed permission gaps/escalations via thread/settings/updated or missing confirmation, and redacts sensitive output', async () => {
    const projectDir = trackTempDir('xm-codex-perm-')
    const userHome = trackTempDir('xm-codex-secret-home-')
    const secretKey = 'sk-real-secret-token-leaktest-888888'

    // 0. Direct fail-closed matrix on assessAppliedCodexPermission
    expect(assessAppliedCodexPermission('ask', '/proj', null, 'linux').ok).toBe(false)
    expect(assessAppliedCodexPermission('ask', '/proj', {}, 'linux').ok).toBe(false)
    expect(assessAppliedCodexPermission('ask', '/proj', { approvalPolicy: 'on-request' }, 'linux').ok).toBe(false)
    expect(
      assessAppliedCodexPermission(
        'ask',
        '/proj',
        {
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          sandbox: { type: 'readOnly', networkAccess: false },
        },
        'linux',
      ),
    ).toEqual({ ok: true, appliedMode: 'ask' })
    expect(
      assessAppliedCodexPermission(
        'ask',
        '/proj',
        {
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          sandbox: { type: 'readOnly', networkAccess: true },
        },
        'linux',
      ).ok,
    ).toBe(false)
    expect(
      assessAppliedCodexPermission(
        'ask',
        '/proj',
        {
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/proj/subdir'], networkAccess: false },
        },
        'linux',
      ),
    ).toEqual({ ok: true, appliedMode: 'ask' })
    expect(
      assessAppliedCodexPermission(
        'ask',
        '/proj',
        {
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/other'], networkAccess: false },
        },
        'linux',
      ).ok,
    ).toBe(false)
    expect(
      assessAppliedCodexPermission(
        'ask',
        'C:\\proj',
        {
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['\\\\?\\C:\\proj\\sub'], networkAccess: false },
        },
        'win32',
      ),
    ).toEqual({ ok: true, appliedMode: 'ask' })

    // 1. Escalation on thread/start -> blocked immediately
    const openEscalated = makeAdapterForScenario({
      userHome,
      realApiKey: secretKey,
      scenario: {
        openOverridePermission: {
          approvalPolicy: 'never',
          sandbox: { type: 'dangerFullAccess' },
        },
      },
    })
    const g1 = createNativeChatGuard(openEscalated.adapter)
    const r1 = await g1.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    await g1.close()

    // 2. Escalation via thread/settings/updated -> turn-failed + session force closed
    const turnEscalated = makeAdapterForScenario({
      userHome,
      realApiKey: secretKey,
      scenario: {
        turnSettingsOverride: {
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/'], networkAccess: true },
        },
      },
    })
    const g2 = createNativeChatGuard(turnEscalated.adapter)
    const o2 = await g2.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(o2.ok).toBe(true)
    if (o2.ok) {
      const s2 = await g2.sendMessage({ requestId: 'req-esc', nativeSessionId: o2.data.nativeSessionId, text: 'hi' })
      expect(s2.ok).toBe(false)
      if (!s2.ok) expect(s2.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    }
    await g2.close()

    // 2b. Permission change (ask -> full-access) without confirming thread/settings/updated -> fail-closed
    const unconfirmedSwitch = makeAdapterForScenario({
      userHome,
      realApiKey: secretKey,
      scenario: {
        skipSettingsUpdatedOnTurn: true,
        streamDeltas: [{ channel: 'text', delta: 'should fail before emitting' }],
      },
    })
    const gSwitchFail = createNativeChatGuard(unconfirmedSwitch.adapter)
    const gSwitchEvents: NativeChatGuardEvent[] = []
    gSwitchFail.subscribe((e) => gSwitchEvents.push(e))
    const oSwitch = await gSwitchFail.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(oSwitch.ok).toBe(true)
    if (oSwitch.ok) {
      await gSwitchFail.sendMessage({
        requestId: 'req-switch-unconfirmed',
        nativeSessionId: oSwitch.data.nativeSessionId,
        permissionMode: 'full-access',
        text: 'switch without confirm',
      })
      await vi.waitFor(() => expect(gSwitchEvents.some((e) => e.type === 'turn-failed')).toBe(true))
      const failEvt = gSwitchEvents.find((e) => e.type === 'turn-failed')
      expect(failEvt && failEvt.type === 'turn-failed' ? failEvt.error.code : null).toBe('PERMISSION_MODE_UNSUPPORTED')
      expect(gSwitchEvents.some((e) => e.type === 'text-delta')).toBe(false)
    }
    await gSwitchFail.close()

    // 2c. Permission change (ask -> full-access) WITH thread/settings/updated -> succeeds
    const confirmedSwitch = makeAdapterForScenario({
      userHome,
      realApiKey: secretKey,
      scenario: {
        streamDeltas: [{ channel: 'text', delta: 'full-access confirmed' }],
      },
    })
    const gSwitchOk = createNativeChatGuard(confirmedSwitch.adapter)
    const gSwitchOkEvents: NativeChatGuardEvent[] = []
    gSwitchOk.subscribe((e) => gSwitchOkEvents.push(e))
    const oSwitchOk = await gSwitchOk.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(oSwitchOk.ok).toBe(true)
    if (oSwitchOk.ok) {
      const sOk = await gSwitchOk.sendMessage({
        requestId: 'req-switch-ok',
        nativeSessionId: oSwitchOk.data.nativeSessionId,
        permissionMode: 'full-access',
        text: 'switch confirmed',
      })
      expect(sOk.ok).toBe(true)
      await vi.waitFor(() => expect(gSwitchOkEvents.some((e) => e.type === 'turn-completed')).toBe(true))
      const started = gSwitchOkEvents.find((e) => e.type === 'turn-started')
      expect(started && started.type === 'turn-started' ? started.permissionMode : null).toBe('full-access')
    }
    await gSwitchOk.close()

    // 3. Redaction in unexpected stderr exit + disconnected
    const leakTest = makeAdapterForScenario({
      userHome,
      realApiKey: secretKey,
      scenario: {
        exitUnexpectedlyOnTurn: {
          stderr: `fatal at ${userHome}\\.codex\\file with key ${secretKey} and Bearer sk-extraSecretToken123456789`,
          code: 1,
        },
      },
    })
    const g3 = createNativeChatGuard(leakTest.adapter)
    const g3Events: NativeChatGuardEvent[] = []
    g3.subscribe((e) => g3Events.push(e))
    const o3 = await g3.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(o3.ok).toBe(true)
    if (o3.ok) {
      await g3.sendMessage({ requestId: 'req-crash', nativeSessionId: o3.data.nativeSessionId, text: 'boom' })
      await vi.waitFor(() => expect(g3Events.some((e) => e.type === 'disconnected')).toBe(true))
    }
    const serialized = JSON.stringify(g3Events)
    expect(serialized).not.toContain(secretKey)
    expect(serialized).not.toContain('sk-extraSecretToken123456789')
    expect(serialized).not.toContain(userHome)
    await g3.close()
  })

  it.each([
    ['a file in the home folder', (home: string) => `🌙 [点击打开《月光骑行》](${home}/Desktop/moon.html)\n\n已按要求跳过测试。`],
    ['an address', () => '资料在 https://example.com?page=2#top ，已经核对过。'],
  ])('shows an answer that names %s once', async (_name, write) => {
    const userHome = trackTempDir('xm-codex-once-home-')
    const answer = write(userHome)
    const { adapter } = makeAdapterForScenario({
      userHome,
      // Real models send a few characters at a time.
      scenario: { streamDeltas: (answer.match(/[\s\S]{1,5}/gu) ?? []).map(delta => ({ channel: 'text', delta })), finalMessage: answer, finalMessageId: 'msg_1' },
    })
    const guard = createNativeChatGuard(adapter)
    const stream = createNativeChatStream({
      lease: { siteId: 'xm', userId: 1, sessionRevision: 1 }, conversationId: 'chat', turnId: 'turn', providerId: 'codex',
      userMessage: { role: 'user', turnId: 'turn', messageId: 'user', content: '画一个动画', createdAt: '2027-01-01T00:00:00Z', status: 'completed' },
      now: () => '2027-01-01T00:00:00Z', isCurrent: () => true, emit() {},
    })
    stream.start()
    let completed = false
    guard.subscribe(event => {
      stream.accept(event)
      completed ||= event.type === 'turn-completed'
    })
    const opened = await guard.openOrResumeSession({ projectFolder: trackTempDir('xm-codex-once-'), permissionMode: 'ask' })
    if (!opened.ok) throw new Error(opened.error.code)
    await guard.sendMessage({ requestId: 'once', nativeSessionId: opened.data.nativeSessionId, text: '画一个动画' })
    await vi.waitFor(() => expect(completed).toBe(true))
    stream.finish({ status: 'completed' })
    expect(stream.answer()).toBe(answer)
    await guard.close()
  })

  it('preserves trailing s/x/sk/xm stream fragments without loss and redacts split sk-... and gateway.token secrets', async () => {
    const projectDir = trackTempDir('xm-codex-stream-')
    const userHome = trackTempDir('xm-codex-stream-home-')
    const splitSecret = 'sk-splitSecretKeyAlphaBeta12345678'

    // 1. Preserve trailing 's', 'x', 'sk', 'xm' (including final single-char 's' / 'x' and reasoning channel)
    const preserveObj = makeAdapterForScenario({
      userHome,
      realApiKey: splitSecret,
      getSensitiveValues: () => [splitSecret],
      scenario: {
        streamDeltas: [
          { channel: 'reasoning', delta: 'reason s' },
          { channel: 'reasoning', delta: 'tep xm' },
          { channel: 'text', delta: 'cats' },
          { channel: 'text', delta: ' box' },
          { channel: 'text', delta: ' ask' },
          { channel: 'text', delta: ' xm' },
          { channel: 'text', delta: ' final ' },
          { channel: 'text', delta: 's' },
        ],
        finalMessage: 'cats box ask xm final s, done',
      },
    })
    const gPreserve = createNativeChatGuard(preserveObj.adapter, { getSensitiveValues: () => [splitSecret] })
    const preserveEvents: NativeChatGuardEvent[] = []
    gPreserve.subscribe((e) => preserveEvents.push(e))

    const openPreserve = await gPreserve.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(openPreserve.ok).toBe(true)
    if (!openPreserve.ok) return
    await gPreserve.sendMessage({
      requestId: 'req-preserve-1',
      nativeSessionId: openPreserve.data.nativeSessionId,
      text: 'stream chars',
    })
    await vi.waitFor(() => expect(preserveEvents.some((e) => e.type === 'turn-completed')).toBe(true))

    const fullText = preserveEvents
      .filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta' && e.channel !== 'reasoning')
      .map((e) => e.delta)
      .join('')
    const fullReasoning = preserveEvents
      .filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta' && e.channel === 'reasoning')
      .map((e) => e.delta)
      .join('')
    expect(fullText).toBe('cats box ask xm final s')
    expect(fullReasoning).toBe('reason step xm')
    expect(preserveEvents.find((e) => e.type === 'turn-completed')).toMatchObject({ text: 'cats box ask xm final s, done', lastMessageOnly: true })

    // Second turn ending with trailing single-char 'x'
    const xObj = makeAdapterForScenario({
      userHome,
      realApiKey: splitSecret,
      getSensitiveValues: () => [splitSecret],
      scenario: {
        streamDeltas: [
          { channel: 'text', delta: 'alpha ' },
          { channel: 'text', delta: 'x' },
        ],
      },
    })
    const gx = createNativeChatGuard(xObj.adapter, { getSensitiveValues: () => [splitSecret] })
    const xEvents: NativeChatGuardEvent[] = []
    gx.subscribe((e) => xEvents.push(e))
    const ox = await gx.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(ox.ok).toBe(true)
    if (ox.ok) {
      await gx.sendMessage({ requestId: 'req-preserve-x', nativeSessionId: ox.data.nativeSessionId, text: 'x' })
      await vi.waitFor(() => expect(xEvents.some((e) => e.type === 'turn-completed')).toBe(true))
    }
    const xText = xEvents
      .filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta' && e.channel !== 'reasoning')
      .map((e) => e.delta)
      .join('')
    expect(xText).toBe('alpha x')

    await gPreserve.close()
    await gx.close()

    // 2. Split sk-... key and gateway.token across chunks -> completely redacted across deltas and turn-completed
    const secretObj = makeAdapterForScenario({
      userHome,
      realApiKey: splitSecret,
      getSensitiveValues: () => [splitSecret],
      scenario: {
        streamGatewayTokenSplit: true,
        streamDeltas: [
          { channel: 'text', delta: 'key is s' },
          { channel: 'text', delta: 'k-splitSecret' },
          { channel: 'text', delta: 'KeyAlphaBeta12345678 and safe s' },
        ],
      },
    })
    const gSecret = createNativeChatGuard(secretObj.adapter, { getSensitiveValues: () => [splitSecret] })
    const secretEvents: NativeChatGuardEvent[] = []
    gSecret.subscribe((e) => secretEvents.push(e))

    const openSecret = await gSecret.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(openSecret.ok).toBe(true)
    if (openSecret.ok) {
      await gSecret.sendMessage({
        requestId: 'req-split-secret',
        nativeSessionId: openSecret.data.nativeSessionId,
        text: 'redact split',
      })
      await vi.waitFor(() => expect(secretEvents.some((e) => e.type === 'turn-completed')).toBe(true))
    }

    const joinedDeltas = secretEvents
      .filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta')
      .map((e) => e.delta)
      .join('')
    const completedEvt = secretEvents.find((e) => e.type === 'turn-completed')
    const serializedAll = JSON.stringify(secretEvents)
    expect(serializedAll).not.toContain(splitSecret)
    expect(serializedAll).not.toContain('xm-lb-')
    expect(joinedDeltas).toContain('[REDACTED]')
    expect(joinedDeltas).toContain('prefix xm ')
    expect(joinedDeltas).toContain(' suffix s')
    expect(completedEvt && completedEvt.type === 'turn-completed' ? completedEvt.text : '').not.toContain('xm-lb-')

    await gSecret.close()
  })

  it.each(['completed', 'failed', 'stopped', 'disconnected'] as const)(
    '2684-16 flushes both redaction tails exactly once when a Codex turn is %s',
    async (ending) => {
      // Both final fragments are literal prefixes of a known sensitive value.
      // A different, complete occurrence crosses the text chunk boundary.
      const secret = 'sk-fixed-test-credential-2684'
      const { adapter } = makeAdapterForScenario({
        getSensitiveValues: () => [secret],
        scenario: {
          streamDeltas: [
            { channel: 'reasoning', delta: '思路 s' },
            { channel: 'text', delta: '回答 sk-' },
            { channel: 'text', delta: 'fixed-test-credential-2684 末尾 sk' },
          ],
          ...(ending === 'failed' ? { failTurnError: { message: 'synthetic failure' } } : {}),
          ...(ending === 'disconnected' ? { exitAfterStream: true } : {}),
          ...(ending === 'stopped' ? { waitForInterrupt: { lateText: '-fixed-test-credential-2684' } } : {}),
        },
      })
      const direct: NativeChatAdapterEvent[] = []
      const guarded: NativeChatGuardEvent[] = []
      adapter.subscribe((event) => direct.push(event))
      const guard = createNativeChatGuard(adapter, { getSensitiveValues: () => [secret] })
      guard.subscribe((event) => guarded.push(event))
      const joined = (events: readonly NativeChatAdapterEvent[], reasoning: boolean) => events
        .filter((e) => e.type === 'text-delta')
        .filter((e) => (e.channel === 'reasoning') === reasoning)
        .map((e) => e.delta).join('')
      try {
        const opened = await guard.openOrResumeSession({
          projectFolder: trackTempDir('xm-codex-tail-'), modelId: 'gpt-5', permissionMode: 'ask',
        })
        expect(opened.ok).toBe(true)
        if (!opened.ok) return
        const { nativeSessionId } = opened.data
        const sent = await guard.sendMessage({ nativeSessionId, requestId: 'req-tail', text: 'test' })
        expect(sent).toMatchObject({ ok: true, data: { accepted: true } })
        if (!sent.ok || !sent.data.accepted) return
        const { turnId } = sent.data
        const expected = '回答 [REDACTED] 末尾 sk'
        if (ending === 'stopped') {
          await vi.waitFor(() => expect(joined(guarded, false)).toBe('回答 [REDACTED] 末尾 '))
          await expect(guard.stopTurn({ nativeSessionId, turnId })).resolves.toMatchObject({
            ok: true, data: { stopped: true, forced: false },
          })
        }
        const failed = ending === 'failed' || ending === 'disconnected'
        const terminalType = failed ? 'turn-failed' : 'turn-completed'
        await vi.waitFor(() => expect(direct.some((e) => e.type === terminalType)).toBe(true))
        if (ending === 'stopped') {
          // Whatever the adapter still held, or receives after the stop, stays behind the closed door.
          expect(joined(guarded, false)).toBe('回答 [REDACTED] 末尾 ')
          expect(joined(guarded, true)).toBe('思路 ')
          expect(guarded.some((e) => e.type === 'turn-completed' || e.type === 'turn-failed')).toBe(false)
          expect(JSON.stringify(guarded)).not.toContain('fixed-test-credential-2684')
          return
        }
        for (const events of [direct, guarded]) {
          expect(joined(events, false)).toBe(expected)
          expect(joined(events, true)).toBe('思路 s')
          expect(JSON.stringify(events)).not.toContain('fixed-test-credential-2684')
          const terminalIndex = events.findIndex((e) => e.type === 'turn-completed' || e.type === 'turn-failed')
          const terminal = events[terminalIndex]
          expect(terminal).toMatchObject({ type: terminalType, turnId, requestId: 'req-tail' })
          if (terminal?.type === 'turn-completed') {
            expect(terminal.text).toBe(joined(events, false))
            expect(terminal.stopReason).toBe('completed')
          }
          expect(events.slice(terminalIndex + 1).some((e) => e.type === 'text-delta')).toBe(false)
        }
      } finally {
        await guard.close()
      }
    },
  )

  it.each([
    ['queued JSON', '', '', 'turn-failed'],
    ['queued SSE', '', '', 'turn-failed'],
    ['HTTP 403', '', '', 'turn-failed'],
    ['queued SSE', ' \n', '  ', 'turn-failed'],
    ['queued JSON', '已回答', '', 'turn-completed'],
    ['HTTP 403', '', '最终回答', 'turn-completed'],
    ['no error', '', '', 'turn-completed'],
  ] as const)('handles a Codex success after %s with delta %j and final message %j as %s', async (format, delta, finalMessage, expected) => {
    const projectFolder = trackTempDir('xm-codex-empty-')
    let hits = 0
    const upstreamBaseUrl = await startMockResponsesUpstream((_req, _body, res) => {
      hits++
      if (format === 'HTTP 403') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"ping"}\r\n\r\n'.repeat(2))
      const refusal = JSON.stringify({ error: { type: 'billing_error', message: 'insufficient balance' } })
      if (format === 'no error') res.end('data: [DONE]\n\n')
      else res.end(format === 'queued JSON' ? refusal : `event: error\ndata: ${refusal}\n\n`)
    })
    const { adapter } = makeAdapterForScenario({
      upstreamBaseUrl,
      getQuotaContext: () => ({ siteId: format === 'HTTP 403' ? 'xm' : 'api' }),
      scenario: {
        hitGatewayOnTurn: true,
        streamDeltas: delta ? [{ channel: 'text', delta }] : [],
        finalMessage,
      },
    })
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((event) => events.push(event))
    try {
      const opened = await guard.openOrResumeSession({ projectFolder, permissionMode: 'ask' })
      if (!opened.ok) throw new Error(opened.error.code)
      await guard.sendMessage({ requestId: 'req-empty', nativeSessionId: opened.data.nativeSessionId, text: 'hi' })
      const terminal = () => events.filter((event) => event.type === 'turn-completed' || event.type === 'turn-failed')
      await vi.waitFor(() => expect(terminal()).toHaveLength(1))
      expect(hits).toBe(1)
      expect(terminal()).toMatchObject([expected === 'turn-failed'
        ? { type: expected, error: { code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' } }
        : { type: expected, ...(delta || finalMessage ? { text: finalMessage || delta } : {}) }])
      expect(JSON.stringify(events)).not.toMatch(/insufficient balance|剩余额度: 0/)
    } finally {
      await guard.close()
    }
  })

  it.each([
    ['xm', 'a newline', { streamDeltas: [{ channel: 'text', delta: '\n' }] }, false],
    ['api', 'a space', { streamDeltas: [{ channel: 'text', delta: ' ' }] }, false],
    ['xm', 'a blank final answer', { streamDeltas: [], finalMessage: ' \t\n' }, false],
    ['api', 'blank reasoning', { streamDeltas: [{ channel: 'reasoning', delta: '　\n' }] }, false],
    ['xm', 'a command then a blank answer', { streamDeltas: [], emitActionItem: true, finalMessage: ' ' }, true],
    ['api', 'actual reasoning', { streamDeltas: [{ channel: 'reasoning', delta: '已分析' }] }, true],
    ['xm', 'a partial reply', { streamDeltas: [{ channel: 'text', delta: '第一步' }], failTurnError: { message: 'failed' } }, true],
  ] as const)('reports the %s wallet refusal to the chat service according to progress after %s', async (siteId, _name, scenario, hasProgress) => {
    let hits = 0
    const upstreamBaseUrl = await startMockResponsesUpstream((_req, _body, res) => {
      hits++
      res.writeHead(403, { 'content-type': 'application/json' })
      const error = siteId === 'xm'
        ? { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' }
        : { type: 'billing_error', message: 'insufficient balance' }
      res.end(JSON.stringify({ error }))
    })
    const f = chatFixture({}, {
      listAccountModels: async () => ['gpt-5'],
      createRuntime: ({ lease }) => {
        const { adapter } = makeAdapterForScenario({
          upstreamBaseUrl, getQuotaContext: () => ({ siteId: lease.siteId }),
          scenario: { ...scenario, hitGatewayOnTurn: true },
        })
        return { adapter, beginTurn: async () => {}, endTurn: () => {}, hasForwarded: () => hits > 0, getSensitiveValues: () => [] }
      },
    })
    if (siteId !== account.siteId) await f.switchTo({ ...account, siteId })
    const id = await f.create()
    const receipt = take(await f.send(id))
    await f.idle()
    const error = hasProgress
      ? { code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry' }
      : { code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' }
    expect(f.events.filter(event => event.type === 'turn-failed' || event.type === 'turn-completed')).toMatchObject([
      { type: 'turn-failed', error, hasProgress, requestSent: true },
    ])
    const detail = await f.read(id)
    expect(detail).toMatchObject({
      runState: 'failed', lastStopHasProgress: hasProgress, lastStopRequestSent: true,
      lastStopReason: hasProgress ? null : 'insufficient-balance',
    })
    expect(detail.messages.at(-1)).toMatchObject({ status: 'failed', failure: error, hasProgress, requestSent: true })
    expect(take(await f.send(id))).toEqual(receipt)
    expect(hits).toBe(1)
  })

  it.each([
    ['gateway', { siteId: 'xm' }, 403, { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' }, 'INSUFFICIENT_BALANCE'],
    ['gateway', { siteId: 'api' }, 403, { type: 'billing_error', message: 'insufficient balance' }, 'INSUFFICIENT_BALANCE'],
    ['gateway', { siteId: 'api' }, 200, { type: 'billing_error', message: 'insufficient balance' }, 'INSUFFICIENT_BALANCE'],
    ['gateway', { siteId: 'xm' }, 200, { type: 'billing_error', message: 'insufficient balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 200, { code: 'insufficient_user_quota', message: '用户额度不足' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 200, { code: 'pre_consume_token_quota_failed', message: 'token quota is not enough' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'api' }, 403, { type: 'billing_error', message: 'api key 5小时限额已用完' }, 'CHAT_ALLOWANCE_LIMIT'],
    ['native', { siteId: 'api' }, 403, { type: 'billing_error', message: 'api key 每周限额已用完' }, 'CHAT_ALLOWANCE_LIMIT'],
    ['disconnect', { siteId: 'xm' }, 403, { code: 'insufficient_quota', message: '上游返回：用户额度不足' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 403, { type: 'billing_error', message: 'insufficient balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'api' }, 403, { message: 'insufficient balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'api' }, 403, { code: 'INSUFFICIENT_BALANCE', message: 'API key 额度已用完' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 403, { code: 'pre_consume_token_quota_failed', message: '用户额度不足, 剩余额度: 0' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 500, { code: 'insufficient_quota', message: 'quota exhausted' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'api' }, 402, { message: 'Payment Required' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'api' }, 429, { code: 'insufficient_quota', message: 'API key 额度已用完' }, 'CHAT_ALLOWANCE_LIMIT'],
    ['gateway', { siteId: 'api' }, 403, { code: 'API_KEY_EXPIRED', message: 'expired credential' }, 'TOOL_NOT_CONFIGURED'],
    ['gateway', { siteId: 'xm' }, 403, { message: '该令牌状态不可用' }, 'TOOL_NOT_CONFIGURED'],
    ['gateway', { siteId: 'xm' }, 403, { message: 'Unauthorized to access group private-demo' }, 'MODEL_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 404, { message: 'model does not exist' }, 'MODEL_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 503, { message: '当前分组下对于模型 example 无可用渠道' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 400, { message: 'maximum context length reached' }, 'CONTEXT_FULL'],
    ['gateway', { siteId: 'xm' }, 429, { code: 'rate_limit_error', message: 'too many requests' }, 'PROVIDER_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 403, { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅: no active subscription' }, 'SUBSCRIPTION_LIMIT'],
    ['gateway', { siteId: 'xm', hasBalance: true }, 403, { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['gateway', { siteId: 'xm' }, 400, { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'too long' }, 'CONTEXT_FULL'],
    ['gateway', { siteId: 'xm' }, 413, { message: 'too large' }, 'ATTACHMENT_LIMIT_EXCEEDED'],
    ['disconnect', { siteId: 'api' }, 403, { type: 'billing_error', message: 'insufficient balance' }, 'INSUFFICIENT_BALANCE'],
    ['disconnect', { siteId: 'xm' }, 403, { type: 'billing_error', message: 'insufficient balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['native', { siteId: 'api' }, 403, { type: 'billing_error', message: 'insufficient balance' }, 'INSUFFICIENT_BALANCE'],
    ['native', { siteId: 'xm' }, 403, { type: 'billing_error', message: 'insufficient balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
  ] as const)('classifies Codex quota failures via %s for %j with HTTP %i and %j as %s', async (route, context, status, error, expected) => {
    const projectFolder = trackTempDir('xm-codex-errcode-')
    let hits = 0
    const upstreamBaseUrl = await startMockResponsesUpstream((_req, _body, res) => {
      hits++
      if (status === 200) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ error })}\n\n`)
        return
      }
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error }))
    })
    const { adapter } = makeAdapterForScenario({
      upstreamBaseUrl,
      getQuotaContext: () => context,
      scenario: {
        hitGatewayOnTurn: route !== 'native',
        exitAfterStream: route === 'disconnect',
        failTurnError: route === 'native'
          ? { statusCode: status, error, customerSafe: true, customerMessage: 'unsafe upstream message' }
          : { message: 'upstream failed' },
      },
    })
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((event) => events.push(event))
    try {
      const opened = await guard.openOrResumeSession({ projectFolder, permissionMode: 'ask' })
      if (!opened.ok) throw new Error(opened.error.code)
      await guard.sendMessage({ requestId: 'req-quota', nativeSessionId: opened.data.nativeSessionId, text: 'hi' })
      const terminal = route === 'disconnect' ? 'disconnected' : 'turn-failed'
      await vi.waitFor(() => expect(events.some((event) => event.type === terminal)).toBe(true))
      expect(hits).toBe(route === 'native' ? 0 : 1)
      const failures = events.filter((event) => event.type === 'turn-failed' || event.type === 'disconnected')
      expect(failures.map((event) => event.type)).toEqual(route === 'disconnect' ? ['turn-failed', 'disconnected'] : ['turn-failed'])
      expect(JSON.stringify(events)).not.toContain(error.message)
      expect(JSON.stringify(events)).not.toContain('unsafe upstream message')
      for (const failure of failures) {
        expect(failure.error).toMatchObject({ code: expected, chatErrorCode: expected })
        if (expected === 'TOOL_NOT_CONFIGURED') {
          expect(failure.error.customerMessage).toContain('密钥已失效')
          expect(failure.error.actionHint).toBe('retry')
        }
        if (error.message.includes('private-demo')) expect(failure.error.customerMessage).toContain('不能使用这个分组')
        if (error.message.includes('no active subscription')) expect(failure.error.customerMessage).toContain('没有生效的订阅')
        if (error.message.includes('限额已用完')) {
          expect(failure.error.customerMessage).toContain(route === 'native' ? '每周' : '5小时')
          expect(failure.error.customerMessage).not.toContain('改额度')
        }
        if (expected === 'INSUFFICIENT_BALANCE') {
          expect(failure.error.actionHint).toBe('topup')
        } else {
          expect(failure.error.actionHint).not.toBe('topup')
          expect(failure.error.customerMessage).not.toContain('充值')
        }
        if (expected === 'MODEL_TEMPORARILY_UNAVAILABLE') {
          expect(failure.error).toMatchObject({ actionHint: 'retry', retryable: true })
        }
      }
    } finally {
      await guard.close()
    }
  })

  it('routes item/tool/requestUserInput to question-requested/respondQuestion without fabricating answers for skipped or idless questions', async () => {
    const projectDir = trackTempDir('xm-codex-question-')
    const secretPass = 'sec-codex-question-secret-9988'
    const { adapter, logFile } = makeAdapterForScenario({
      scenario: {
        approvalSequence: [
          {
            method: 'item/tool/requestUserInput',
            params: {
              itemId: 'u-multi',
              questions: [
                {
                  id: 'q-choice',
                  header: '策略',
                  question: '选哪个方案？',
                  options: [{ label: '方案A', description: '推荐' }, { label: '方案B' }],
                },
                {
                  id: 'q-skip',
                  question: '可跳过题（留空不能被代填）',
                  options: [{ label: '默认一' }, { label: '默认二' }],
                },
                {
                  id: 'q-secret',
                  question: '请输入秘钥口令',
                  isOther: true,
                  isSecret: true,
                  options: [],
                },
              ],
            },
          },
          {
            method: 'item/tool/requestUserInput',
            params: {
              itemId: 'u-missing-id',
              questions: [{ question: '没有 id 的 malformed 题', options: [{ label: 'X' }] }],
            },
          },
          {
            method: 'item/tool/requestUserInput',
            params: {
              itemId: 'u-malformed-options',
              questions: [{ id: 'q-bad-opt', question: '畸形 options 必须直接退回', options: 'invalid' }],
            },
          },
          {
            method: 'item/tool/requestUserInput',
            params: {
              itemId: 'u-malformed-fields',
              questions: [
                {
                  id: 'q-bad-field',
                  question: '畸形字段类型必须直接退回',
                  header: 123,
                  isOther: 'yes',
                  options: [{ label: 'A', description: 456 }],
                },
              ],
            },
          },
          {
            method: 'item/tool/requestUserInput',
            params: {
              itemId: 'u-too-many-questions',
              questions: Array.from({ length: 9 }, (_, idx) => ({
                id: `q-over-${idx + 1}`,
                question: `超限题目 ${idx + 1}`,
                options: [{ label: '确认' }],
              })),
            },
          },
          {
            method: 'item/tool/requestUserInput',
            params: {
              itemId: 'u-unanswered',
              questions: [{ id: 'q-opt', question: '整组跳过', options: [{ label: '确认' }] }],
            },
          },
        ],
        streamDeltas: [{ channel: 'text', delta: `after secret ${secretPass} done` }],
      },
    })

    const guard = createNativeChatGuard(adapter)
    const questionEvents: Array<Extract<NativeChatGuardEvent, { type: 'question-requested' }>> = []
    const textDeltas: string[] = []
    let completed = false
    guard.subscribe((evt) => {
      if (evt.type === 'question-requested') questionEvents.push(evt)
      if (evt.type === 'text-delta') textDeltas.push(evt.delta)
      if (evt.type === 'turn-completed') completed = true
    })

    const opened = await guard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    await guard.sendMessage({ requestId: 'req-q-flow', nativeSessionId: sid, text: 'ask me' })

    // 1. 第一组提问：回答 q-choice + q-secret，故意跳过 q-skip
    await vi.waitFor(() => expect(questionEvents.length).toBeGreaterThanOrEqual(1))
    const firstQ = questionEvents[0]!
    expect(firstQ.questions.map((q) => q.id)).toEqual(['q-choice', 'q-skip', 'q-secret'])
    expect(firstQ.questions[2]?.secretInput).toBe(true)
    expect(firstQ.questions[2]?.allowFreeText).toBe(true)

    const ans1 = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: firstQ.questionId,
      answers: { 'q-choice': ['方案B'] },
      freeTextAnswers: { 'q-secret': secretPass },
    })
    expect(ans1).toEqual({ ok: true, data: { questionId: firstQ.questionId, accepted: true, unanswered: false } })

    // 2. 第二组缺少题号 -> 自动退回 { answers: {} } 不透出；直接来到第三组
    await vi.waitFor(() => expect(questionEvents.length).toBeGreaterThanOrEqual(2))
    const secondQ = questionEvents[1]!
    expect(secondQ.questions[0]?.id).toBe('q-opt')

    const ans2 = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: secondQ.questionId,
      answers: {},
      unanswered: true,
    })
    expect(ans2).toEqual({ ok: true, data: { questionId: secondQ.questionId, accepted: true, unanswered: true } })

    await vi.waitFor(() => expect(completed).toBe(true))
    expect(questionEvents).toHaveLength(2)
    expect(textDeltas.join('')).not.toContain(secretPass)

    const replies = readJsonLines(logFile).filter((l) => l.type === 'approval-reply')
    expect(replies).toHaveLength(6)
    expect(replies[0]?.reply).toEqual({
      answers: {
        'q-choice': { answers: ['方案B'] },
        'q-secret': { answers: [secretPass] },
      },
    })
    expect(Object.hasOwn((replies[0]?.reply as { answers: Record<string, unknown> }).answers, 'q-skip')).toBe(false)
    expect(replies[1]?.reply).toEqual({ answers: {} })
    expect(replies[2]?.reply).toEqual({ answers: {} })
    expect(replies[3]?.reply).toEqual({ answers: {} })
    expect(replies[4]?.reply).toEqual({ answers: {} })
    expect(replies[5]?.reply).toEqual({ answers: {} })

    await guard.close()
  })

  it('verifies cwd on resume/start, prefers thread/tokenUsage/updated over gateway usage, preserves idle session on pre-send errors, and propagates forceTerminate timeout', async () => {
    const projectDir = trackTempDir('xm-codex-cwd-')
    const wrongDir = trackTempDir('xm-codex-wrong-cwd-')

    // 1. thread/resume 错目录与缺 cwd 均被拒
    const wrongCwdObj = makeAdapterForScenario({
      scenario: { resumeCwd: wrongDir },
    })
    const gWrong = createNativeChatGuard(wrongCwdObj.adapter)
    const rWrong = await gWrong.openOrResumeSession({
      projectFolder: projectDir,
      nativeSessionId: 'thr_wrong_cwd',
      permissionMode: 'ask',
    })
    expect(rWrong.ok).toBe(false)
    if (!rWrong.ok) expect(rWrong.error.code).toBe('INVALID_INPUT')
    await gWrong.close()

    const missingCwdObj = makeAdapterForScenario({
      scenario: { resumeCwd: null },
    })
    const gMiss = createNativeChatGuard(missingCwdObj.adapter)
    const rMiss = await gMiss.openOrResumeSession({
      projectFolder: projectDir,
      nativeSessionId: 'thr_missing_cwd',
      permissionMode: 'ask',
    })
    expect(rMiss.ok).toBe(false)
    if (!rMiss.ok) expect(rMiss.error.code).toBe('INVALID_INPUT')
    await gMiss.close()

    // 2. thread/tokenUsage/updated 权威优先 + 发送前拒绝附件/skillIds/空模型 + 空闲 stopTurn 不杀会话
    const noisyUpstreamUrl = await startMockResponsesUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          usage: { input_tokens: 9999, output_tokens: 8888, total_tokens: 18887 },
        }),
      )
    })
    const authObj = makeAdapterForScenario({
      upstreamBaseUrl: noisyUpstreamUrl,
      resolveAttachment: async () => null,
      scenario: {
        hitGatewayOnTurn: true,
        protocolUsage: {
          modelContextWindow: 258400,
          last: {
            inputTokens: 140,
            cachedInputTokens: 20,
            outputTokens: 35,
            totalTokens: 175,
          },
        },
        streamDeltas: [{ channel: 'text', delta: 'usage-checked' }],
      },
    })
    const gAuth = createNativeChatGuard(authObj.adapter)
    const authEvents: NativeChatGuardEvent[] = []
    gAuth.subscribe((e) => authEvents.push(e))
    const oAuth = await gAuth.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(oAuth.ok).toBe(true)
    if (!oAuth.ok) return
    const sid = oAuth.data.nativeSessionId

    // 缺真实附件（即使带虚假 path）-> ATTACHMENT_NOT_FOUND + 0 turn/start + 空闲 stopTurn 后会话仍可用
    const badAtt = await gAuth.sendMessage({
      requestId: 'req-missing-att',
      nativeSessionId: sid,
      text: 'with missing att',
      attachments: [
        {
          attachmentId: 'att-missing',
          name: 'x.png',
          kind: 'image',
          sizeBytes: 10,
          path: 'C:\\spoof\\x.png',
        } as unknown as import('../types').ChatMessageAttachmentInput,
      ],
    })
    expect(badAtt.ok).toBe(false)
    if (!badAtt.ok) expect(badAtt.error.code).toBe('ATTACHMENT_NOT_FOUND')

    const badSkill = await gAuth.sendMessage({
      requestId: 'req-bad-skill',
      nativeSessionId: sid,
      text: 'bad skill',
      skillIds: ['../bad'],
    })
    expect(badSkill.ok).toBe(false)
    if (!badSkill.ok) expect(badSkill.error.code).toBe('INVALID_INPUT')

    // Direct session without modelId throws MODEL_UNAVAILABLE and leaves session usable for valid follow-up
    const directNoModelObj = makeAdapterForScenario({
      scenario: {
        omitResumeModel: true,
        streamDeltas: [{ channel: 'text', delta: 'recovered-after-empty-model' }],
      },
    })
    const directSess = await directNoModelObj.adapter.openOrResumeSession({
      projectFolder: projectDir,
      permissionMode: 'ask',
    })
    await expect(
      directNoModelObj.adapter.sendMessage({
        requestId: 'req-empty-model',
        nativeSessionId: directSess.nativeSessionId,
        text: 'empty',
        modelId: null,
        permissionMode: 'ask',
      }),
    ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
    expect(readJsonLines(directNoModelObj.logFile).filter((l) => l.type === 'turn/start')).toHaveLength(0)

    // Idle session stopTurn returns stopped:true cleanly without interrupting or killing session
    const idleStopDirect = await directNoModelObj.adapter.stopTurn({ nativeSessionId: directSess.nativeSessionId })
    expect(idleStopDirect).toMatchObject({ stoppedTurnId: null, abortedUpstream: true, stopped: true })
    const validAfterEmptyModel = await directNoModelObj.adapter.sendMessage({
      requestId: 'req-after-empty-model',
      nativeSessionId: directSess.nativeSessionId,
      text: 'valid now',
      modelId: 'gpt-5',
      permissionMode: 'ask',
    })
    expect(validAfterEmptyModel.accepted).toBe(true)
    await directNoModelObj.adapter.forceTerminate({ nativeSessionId: directSess.nativeSessionId })

    // Idle stopTurn through guard as well
    const idleStop = await gAuth.stopTurn({ nativeSessionId: sid })
    expect(idleStop.ok).toBe(true)

    const goodSend = await gAuth.sendMessage({
      requestId: 'req-auth-usage',
      nativeSessionId: sid,
      text: 'check usage',
      modelId: null,
    })
    expect(goodSend.ok).toBe(true)
    await vi.waitFor(() => expect(authEvents.some((e) => e.type === 'turn-completed')).toBe(true))
    const done = authEvents.find((e) => e.type === 'turn-completed')
    expect(done && done.type === 'turn-completed' ? done.usage : null).toEqual({
      inputTokens: 140,
      cacheReadTokens: 20,
      outputTokens: 35,
      totalTokens: 175,
      contextWindowTokens: 258400,
    })
    const turnStartLogs = readJsonLines(authObj.logFile).filter((l) => l.type === 'turn/start')
    expect(turnStartLogs).toHaveLength(1)
    await gAuth.close()
  })

  it('propagates forceTerminate timeout and rejects unauthenticated asset resolver calls', async () => {
    const projectDir = trackTempDir('xm-codex-force-to-')

    // forceTerminate timeout propagates error instead of swallowing failure
    class HungForceChild extends EventEmitter {
      stdin = Object.assign(new EventEmitter(), {
        write: (chunk: string) => {
          const line = chunk.trim()
          if (!line) return true
          try {
            const msg = JSON.parse(line) as { id?: string; method?: string; params?: Record<string, unknown> }
            if (msg.method === 'initialize') {
              queueMicrotask(() => {
                this.stdout.emit('data', `${JSON.stringify({ id: msg.id, result: { userAgent: 'codex-fake/1.0' } })}\n`)
              })
            } else if (msg.method === 'thread/start') {
              queueMicrotask(() => {
                this.stdout.emit(
                  'data',
                  `${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: { id: 'thr_hung_kill', cwd: projectDir, model: 'gpt-5' },
                      cwd: projectDir,
                      model: 'gpt-5',
                      approvalPolicy: 'on-request',
                      approvalsReviewer: 'user',
                      sandbox: { type: 'workspaceWrite', writableRoots: [projectDir], networkAccess: false },
                    },
                  })}\n`,
                )
              })
            }
          } catch {
            // ignore
          }
          return true
        },
        end: () => undefined,
      })
      stdout = new EventEmitter()
      stderr = new EventEmitter()
      kill = () => true
    }
    const hungAdapter = createCodexNativeChatAdapter({
      resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-hung' }),
      resolveCommand: async () => ({ executable: 'codex', argv: [] }),
      spawnProcess: (() => {
        const child = new HungForceChild()
        queueMicrotask(() => child.emit('spawn'))
        return child
      }) as unknown as SpawnAppServerProcess,
    })
    const hungHandle = await hungAdapter.openOrResumeSession({
      projectFolder: projectDir,
      modelId: 'gpt-5',
      permissionMode: 'ask',
    })
    await expect(
      hungAdapter.forceTerminate({ nativeSessionId: hungHandle.nativeSessionId, timeoutMs: 40 }),
    ).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_FAILED' })

    // 3. createAiAssetStoreAttachmentResolver rejects unauthenticated user
    const unauthResolver = createAiAssetStoreAttachmentResolver({
      store: {
        readOwned: async () => {
          throw new Error('should not read')
        },
        resolveOwnedFilePath: async () => {
          throw new Error('should not resolve')
        },
      },
      getUserId: () => null,
    })
    await expect(
      unauthResolver({ attachmentId: 'a1', name: 'img.png', kind: 'image', sizeBytes: 10 }),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' })
  })

  it('2682-10 disables features.goals, blocks post-turn loopback requests (0 upstream hits), and interrupts active subagent turns on parent completion', async () => {
    const projectDir = trackTempDir('xm-codex-goals-subagent-')
    let upstreamHits = 0
    const upstreamBaseUrl = await startMockResponsesUpstream((_req, _body, res) => {
      upstreamHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }))
    })

    const { adapter, logFile } = makeAdapterForScenario({
      upstreamBaseUrl,
      scenario: {
        spawnSubagentTurn: { subThreadId: 'thr_sub_99', subTurnId: 'turn_sub_99' },
        postTurnLoopbackPing: true,
      },
    })
    const guard = createNativeChatGuard(adapter)
    try {
      const events: NativeChatGuardEvent[] = []
      guard.subscribe((evt) => events.push(evt))

      const openRes = await guard.openOrResumeSession({
        projectFolder: projectDir,
        modelId: 'gpt-5',
        permissionMode: 'ask',
      })
      expect(openRes.ok).toBe(true)
      if (!openRes.ok) return

      const sendRes = await guard.sendMessage({
        requestId: 'req-subagent-1',
        nativeSessionId: openRes.data.nativeSessionId,
        text: 'run work and finish',
      })
      expect(sendRes.ok).toBe(true)
      await vi.waitFor(() => expect(events.some((e) => e.type === 'turn-completed')).toBe(true))

      await vi.waitFor(() => {
        const logs = readJsonLines(logFile)
        expect(logs.some((l) => l.type === 'post-turn-gateway-ping')).toBe(true)
        expect(
          logs.some(
            (l) =>
              l.type === 'turn/interrupt'
              && (l.params as { threadId?: string; turnId?: string } | undefined)?.threadId === 'thr_sub_99',
          ),
        ).toBe(true)
      })

      const logs = readJsonLines(logFile)
      const boot = logs.find((l) => l.type === 'boot') as { argv?: string[] } | undefined
      expect(boot?.argv).toContain('features.goals=false')
      expect(boot?.argv).toContain('features.memories=false')
      const threadStart = logs.find((l) => l.type === 'thread/start') as
        | { params?: { config?: Record<string, unknown> } }
        | undefined
      expect(threadStart?.params?.config?.['features.goals']).toBe(false)
      expect(threadStart?.params?.config?.['features.memories']).toBe(false)

      const ping = logs.find((l) => l.type === 'post-turn-gateway-ping') as
        | { status?: number; body?: string }
        | undefined
      expect(ping?.status).toBe(403)
      expect(ping?.body).toContain('TURN_NOT_ACTIVE')
      expect(upstreamHits).toBe(0)

      const interrupts = logs.filter((l) => l.type === 'turn/interrupt') as Array<{
        params?: { threadId?: string; turnId?: string }
      }>
      expect(interrupts.some((i) => i.params?.threadId === 'thr_sub_99' && i.params?.turnId === 'turn_sub_99')).toBe(true)
    } finally {
      await guard.close()
    }
  })

  it('2682-16 asks the customer for a helper that this turn started, and declines every other request', async () => {
    const first = { threadId: 'private-helper-1', turnId: 'private-turn-1', command: 'private-command' }
    const second = { threadId: 'private-helper-2', turnId: 'private-turn-2', reason: 'private-reason' }
    const command = 'item/commandExecution/requestApproval'
    const fileChange = 'item/fileChange/requestApproval'
    const added = { type: 'fileChange', id: 'made', changes: [{ path: '/made.txt', kind: { type: 'add' }, diff: 'hello' }] }
    // Replay the same notifications during turn_2. Neither the old parent registration
    // nor a delayed child turn/started may attribute these requests to the new turn.
    const { adapter, logFile } = makeAdapterForScenario({
      scenario: {
        approvalSequence: [
          { method: command, params: { ...first, threadId: 'private-unknown' } },
          {
            method: command, params: first,
            notificationsBefore: [
              {
                method: 'item/started',
                params: {
                  item: {
                    type: 'collabAgentToolCall', id: 'mismatch', senderThreadId: 'private-unknown',
                    receiverThreadIds: [first.threadId],
                  },
                },
              },
              { method: 'turn/started', params: first },
            ],
          },
          {
            method: command, params: first,
            notificationsBefore: [
              {
                method: 'item/started',
                params: {
                  turnId: 'turn_1',
                  item: { type: 'collabAgentToolCall', id: 'spawn', receiverThreadIds: [first.threadId, second.threadId] },
                },
              },
              { method: 'turn/started', params: first },
            ],
          },
          { method: fileChange, params: { ...first, itemId: 'made' }, notificationsBefore: [{ method: 'item/started', params: { ...first, item: added } }] },
          { method: fileChange, params: second },
          { method: 'applyPatchApproval', params: second, notificationsBefore: [{ method: 'turn/started', params: second }] },
          { method: 'execCommandApproval', params: second },
          { method: 'item/permissions/requestApproval', params: first },
          { method: 'item/tool/requestUserInput', params: first },
          { method: command, params: { ...first, turnId: 'private-stale' } },
          { method: command, params: { ...first, turnId: null } },
          { method: command, params: first, notificationsBefore: [{ method: 'turn/completed', params: first }] },
          { method: fileChange, params: second, notificationsBefore: [{ method: 'thread/closed', params: second }] },
        ],
      },
    })
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((event) => {
      events.push(event)
      if (event.type !== 'approval-requested') return
      void guard.respondApproval({
        nativeSessionId: event.nativeSessionId, approvalId: event.approvalId, decision: event.subagentNumber === 1 ? 'allow-once' : 'deny',
      })
    })
    try {
      const opened = await guard.openOrResumeSession({
        projectFolder: trackTempDir('xm-codex-helper-'), permissionMode: 'ask', modelId: 'gpt-5',
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const { nativeSessionId } = opened.data
      for (const requestId of ['req-helper-1', 'req-helper-2']) {
        expect((await guard.sendMessage({ nativeSessionId, requestId, text: 'test' })).ok).toBe(true)
        await vi.waitFor(() => expect(events.some((e) => e.type === 'turn-completed' && e.requestId === requestId)).toBe(true))
      }
      const decline = { decision: 'decline' }
      const replies = [
        decline, decline, { decision: 'accept' }, { decision: 'accept' }, decline, { decision: 'denied' }, { decision: 'denied' },
        { permissions: {}, scope: 'turn' }, { answers: {} }, decline, decline, decline, decline,
      ]
      expect(readJsonLines(logFile).filter((l) => l.type === 'approval-reply').map((l) => l.reply)).toEqual([
        // The second turn has not started these helpers, so nothing is accepted there.
        ...replies, ...replies.map((reply) => 'decision' in reply && reply.decision === 'accept' ? decline : reply),
      ])
      const turn = { threadId: nativeSessionId, turnId: 'turn_1' }
      expect(events.filter((e) => e.type === 'approval-requested' && e.requestId === 'req-helper-1')).toMatchObject([
        { turnId: 'turn_1', subagentNumber: 1, arguments: { ...turn, command: 'private-command' }, allowedDecisions: ['allow-once', 'deny'] },
        { turnId: 'turn_1', subagentNumber: 1, arguments: { ...turn, changes: [{ path: '/made.txt' }] } },
      ])
      expect(events.some((e) => e.type === 'question-requested')).toBe(false)
      expect(JSON.stringify(events)).not.toMatch(/private-(?:helper|turn|unknown|stale)/)
      const actions = events.filter((e) => e.type === 'action-completed')
      const base = {
        type: 'action-completed', nativeSessionId, turnId: 'turn_1', requestId: 'req-helper-1',
        status: 'canceled', actionId: expect.any(String),
      }
      expect(actions).toEqual([
        { ...base, actionType: 'subagent_file_change_denied', output: { subagentNumber: 2 } },
        { ...base, actionType: 'subagent_command_denied', output: { subagentNumber: 2 } },
      ])
      expect(new Set(actions.map((e) => e.actionId)).size).toBe(2)
    } finally {
      await guard.close()
    }
  })

  it('2682-12 completes turn when /alpha/search returns HTTP 500 without corrupting turn usage or status', async () => {
    const projectDir = trackTempDir('xm-codex-search-500-')
    let seenSearchHits = 0
    const upstreamBaseUrl = await startMockResponsesUpstream((req, _body, res) => {
      if (req.url === '/v1/alpha/search') {
        seenSearchHits += 1
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'search upstream failed' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } }))
    })

    const { adapter, logFile } = makeAdapterForScenario({
      upstreamBaseUrl,
      scenario: {
        searchBeforeTurnComplete: true,
        hitGatewayOnTurn: true,
      },
    })
    const guard = createNativeChatGuard(adapter)
    try {
      const events: NativeChatGuardEvent[] = []
      guard.subscribe((evt) => events.push(evt))

      const openRes = await guard.openOrResumeSession({
        projectFolder: projectDir,
        modelId: 'gpt-5',
        permissionMode: 'ask',
      })
      expect(openRes.ok).toBe(true)
      if (!openRes.ok) return

      const sendRes = await guard.sendMessage({
        requestId: 'req-search-500',
        nativeSessionId: openRes.data.nativeSessionId,
        text: 'search something',
      })
      expect(sendRes.ok).toBe(true)
      await vi.waitFor(() => expect(events.some((e) => e.type === 'turn-completed')).toBe(true))
      expect(events.some((e) => e.type === 'turn-failed')).toBe(false)
      expect(seenSearchHits).toBe(1)
      const logs = readJsonLines(logFile)
      expect(logs.find((l) => l.type === 'alpha-search-result')).toMatchObject({ status: 500 })
    } finally {
      await guard.close()
    }
  })

  it('2682-14 preserves exact-case OpenAI model_provider from config.toml on start and resume', async () => {
    const projectDir = trackTempDir('xm-codex-upper-openai-proj-')
    const userHome = trackTempDir('xm-codex-upper-openai-home-')
    const codexHome = path.join(userHome, '.codex')
    fs.mkdirSync(codexHome, { recursive: true })
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model_provider = "OpenAI"\n', 'utf8')

    const { adapter, logFile } = makeAdapterForScenario({
      userHome,
      scenario: {},
    })
    const guard = createNativeChatGuard(adapter)
    try {
      const openRes = await guard.openOrResumeSession({
        projectFolder: projectDir,
        modelId: 'gpt-5',
        permissionMode: 'ask',
      })
      expect(openRes.ok).toBe(true)

      const boots = readJsonLines(logFile).filter((l) => l.type === 'boot') as Array<{
        activeModelProvider?: string
      }>
      expect(boots.some((b) => b.activeModelProvider === 'OpenAI')).toBe(true)
      expect(boots.some((b) => b.activeModelProvider === 'XingmangAI')).toBe(false)
    } finally {
      await guard.close()
    }
  })
})
