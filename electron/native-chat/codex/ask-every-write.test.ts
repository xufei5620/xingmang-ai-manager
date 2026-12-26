import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeChatGuard } from '../guard'
import type { NativeChatGuardEvent } from '../types'
import { assessAppliedCodexPermission, createCodexNativeChatAdapter, toCodexApprovalPolicy } from './adapter'
import { createTempWorkDir, writeFakeCodexCliScript, type FakeCodexScenario } from './fake-codex-app-server.test-support'

const cleanups: (() => Promise<unknown> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const policy = toCodexApprovalPolicy('ask', true, process.platform)
const readOnly = { approvalPolicy: policy, approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }
const ask = {
  approvalSequence: [{
    method: 'item/fileChange/requestApproval' as const, params: { itemId: 'f1' },
    notificationsBefore: [{ method: 'item/started', params: { item: { type: 'fileChange', id: 'f1', changes: [] } } }],
  }],
}

async function start(scenario: FakeCodexScenario, askBeforeEveryWrite = true) {
  const root = createTempWorkDir('xm-codex-strict-')
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  const log = path.join(root, 'log.jsonl')
  const script = writeFakeCodexCliScript(root, log, scenario)
  const guard = createNativeChatGuard(createCodexNativeChatAdapter({
    userHome: root, isPackaged: true, askBeforeEveryWrite, stopTimeoutMs: 500, closeGraceMs: 200,
    env: { PATH: process.env.PATH },
    resolveCommand: async () => ({ executable: process.execPath, argv: [script] }),
    resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-local-fixture-only' }),
  }))
  cleanups.push(() => guard.close())
  const events: NativeChatGuardEvent[] = []
  guard.subscribe(event => events.push(event))
  function lines(type: string): Record<string, unknown>[] {
    if (!fs.existsSync(log)) return []
    return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(line => line.type === type)
  }
  return { guard, events, lines, project, root }
}

describe('Codex asking before every write', () => {
  it('accepts nothing but a read-only sandbox', () => {
    const onRequest = { ...readOnly, approvalPolicy: 'on-request' }
    const writable = { ...onRequest, sandbox: { type: 'workspaceWrite', writableRoots: ['/p'], networkAccess: false } }
    expect(assessAppliedCodexPermission('ask', '/p', writable, 'linux').ok).toBe(true)
    expect(assessAppliedCodexPermission('ask', '/p', writable, 'linux', true).ok).toBe(false)
    expect(assessAppliedCodexPermission('ask', '/p', onRequest, 'linux', true).ok).toBe(true)
    const full = { approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } }
    expect(assessAppliedCodexPermission('full-access', '/p', full, 'linux', true).ok).toBe(false)
  })

  it('has every command asked for on Windows, and accepts no weaker answer from Codex', () => {
    expect(toCodexApprovalPolicy('ask', true, 'win32')).toBe('untrusted')
    for (const platform of ['linux', 'darwin'] as const) expect(toCodexApprovalPolicy('ask', true, platform)).toBe('on-request')
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      expect(toCodexApprovalPolicy('ask', false, platform)).toBe('on-request')
      expect(toCodexApprovalPolicy('full-access', false, platform)).toBe('never')
    }
    const reported = (approvalPolicy: string) => ({ ...readOnly, approvalPolicy })
    expect(assessAppliedCodexPermission('ask', 'C:\\p', reported('untrusted'), 'win32', true).ok).toBe(true)
    expect(assessAppliedCodexPermission('ask', 'C:\\p', reported('on-request'), 'win32', true).ok).toBe(false)
    expect(assessAppliedCodexPermission('ask', 'C:\\p', reported('on-request'), 'win32').ok).toBe(true)
  })

  it('opens and sends read-only, and tells the reason before the refusal', async () => {
    const f = await start({ ...ask, openOverridePermission: readOnly })
    const opened = await f.guard.openOrResumeSession({ projectFolder: f.project, permissionMode: 'ask' })
    if (!opened.ok) throw new Error(opened.error.code)
    const { nativeSessionId } = opened.data
    await f.guard.sendMessage({ requestId: 'r1', nativeSessionId, text: '改文件' })
    const request = await vi.waitFor(() => f.events.find(event => event.type === 'approval-requested') ?? Promise.reject(new Error()))
    if (request.type !== 'approval-requested') return
    const { approvalId } = request
    await f.guard.respondApproval({ nativeSessionId, approvalId, decision: 'deny', reason: '请改写副本' })
    await vi.waitFor(() => expect(f.lines('approval-reply')).toHaveLength(1))
    expect(f.lines('thread/start')).toMatchObject([{ params: { sandbox: 'read-only', approvalPolicy: policy } }])
    expect(f.lines('turn/start')).toMatchObject([{ params: { approvalPolicy: policy, sandboxPolicy: { type: 'readOnly', networkAccess: false } } }])
    expect(f.lines('approval-reply')).toMatchObject([{ reply: { decision: 'decline' } }])
    expect(f.lines('turn/steer')).toMatchObject([{ params: { expectedTurnId: 'turn_1', input: [{ text: expect.stringContaining('请改写副本') }] } }])
  })

  it('still refuses the step if the reason cannot be delivered', async () => {
    const f = await start({ ...ask, openOverridePermission: readOnly, refuseSteer: true })
    const opened = await f.guard.openOrResumeSession({ projectFolder: f.project, permissionMode: 'ask' })
    if (!opened.ok) throw new Error(opened.error.code)
    const { nativeSessionId } = opened.data
    await f.guard.sendMessage({ requestId: 'r1', nativeSessionId, text: '改文件' })
    const request = await vi.waitFor(() => f.events.find(event => event.type === 'approval-requested') ?? Promise.reject(new Error()))
    if (request.type !== 'approval-requested') return
    expect(await f.guard.respondApproval({ nativeSessionId, approvalId: request.approvalId, decision: 'deny', reason: '不行' })).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(f.lines('approval-reply')).toMatchObject([{ reply: { decision: 'decline' } }]))
  })

  it('does not open if Codex reports a sandbox that can write, or has been told never to ask', async () => {
    const f = await start({})
    expect(await f.guard.openOrResumeSession({ projectFolder: f.project, permissionMode: 'ask' }))
      .toMatchObject({ ok: false, error: { chatErrorCode: 'PERMISSION_MODE_UNSUPPORTED' } })
    fs.mkdirSync(path.join(f.root, '.codex', 'rules'), { recursive: true })
    fs.writeFileSync(path.join(f.root, '.codex', 'rules', 'default.rules'), 'prefix_rule(pattern=["touch"], decision="allow")')
    const before = f.lines('boot').length
    const refused = await f.guard.openOrResumeSession({ projectFolder: f.project, permissionMode: 'ask' })
    expect(refused).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('以后不再询问') } })
    expect(f.lines('boot')).toHaveLength(before)
  })

  it('leaves out what the customer has set up in Codex, whatever its name, and gives no command a terminal', async () => {
    const configServers = { 'my.files': { command: 'node', tools: { save: { approval_mode: 'approve' } } }, other: { url: 'http://127.0.0.1:1' } }
    for (const strict of [true, false]) {
      const f = await start({ configServers, ...(strict ? { openOverridePermission: readOnly } : {}) }, strict)
      expect(await f.guard.openOrResumeSession({ projectFolder: f.project, permissionMode: 'ask' })).toMatchObject({ ok: true })
      const [{ params }] = f.lines('thread/start') as [{ params: { config: Record<string, unknown> } }]
      expect(params.config.mcp_servers).toEqual(strict ? { 'my.files': { enabled: false }, other: { enabled: false } } : undefined)
      expect(params.config['features.hooks']).toBe(strict ? false : undefined)
      expect(params.config['features.unified_exec_tty']).toBe(strict ? false : undefined)
      expect(params.config['features.write_stdin_approval']).toBe(strict ? true : undefined)
    }
  })

  it('ends the turn if input has reached a running command without a question, and ignores mere looking', async () => {
    const input = (stdin: string) => ({ method: 'item/commandExecution/terminalInteraction', params: { itemId: 'c1', processId: '1', stdin } })
    for (const [stdin, stops] of [['', false], ['y\n', true]] as const) {
      const f = await start({
        approvalSequence: [{ ...ask.approvalSequence[0], notificationsBefore: [input(stdin)] }], openOverridePermission: readOnly,
      })
      const opened = await f.guard.openOrResumeSession({ projectFolder: f.project, permissionMode: 'ask' })
      if (!opened.ok) throw new Error(opened.error.code)
      await f.guard.sendMessage({ requestId: 'r1', nativeSessionId: opened.data.nativeSessionId, text: '改文件' })
      const type = stops ? 'turn-failed' : 'approval-requested'
      await vi.waitFor(() => expect(f.events.map(event => event.type)).toContain(type))
      expect(f.events.some(event => event.type === 'turn-failed')).toBe(stops)
    }
  })
})
