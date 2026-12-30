import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFakeHostedChatPort, type FakeHostedTurn } from '../native-chat/internal/fake.test-support'
import type { HostedChatEvent, HostedChatPort } from '../native-chat/internal/types'
import { createTaskRollbackService } from '../task-rollback'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { AgentEvent } from './agent-port'
import type { TeamworkSnapshot } from '../ui-bridge/core/teamwork-contract'
import { classifyChatFailure, createHostedAgents } from './hosted-agents'
import { createTeamworkService } from './service'
import { describePlanFailure } from './view'

const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
let base: string
let folder: string

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-hosted-')))
  folder = path.join(base, '项目')
  fs.mkdirSync(folder)
})

afterEach(() => fs.rmSync(base, { recursive: true, force: true }))

function connect(onTurn?: (turn: FakeHostedTurn) => void | Promise<void>, platform: NodeJS.Platform = 'darwin') {
  const chats = createFakeHostedChatPort({ origin: 'teamwork', lease, onTurn })
  // 假入口的厂商清单比真的少几项，这里补成真的样子。
  const outside = new Set<(event: HostedChatEvent) => void>()
  const port: HostedChatPort = {
    ...chats.port,
    subscribe(listener) {
      outside.add(listener)
      const stop = chats.port.subscribe(listener)
      return () => { outside.delete(listener); stop() }
    },
    listProviders: async () => ({ ok: true, data: { providers: ['dsh', 'codex', 'claude'].map((id) => ({ id, displayName: id, availability: 'ready', billingSource: { activeSource: 'xingmang-account' } })) } as never }),
  }
  const agents = createHostedAgents({ chats: port, isOnline: () => true, getLease: () => lease, platform })
  const events: AgentEvent[] = []
  agents.subscribe((event) => events.push(event))
  return { chats, agents, events, emit: (event: HostedChatEvent) => { for (const listener of outside) listener(event) } }
}

function finish(turn: FakeHostedTurn, value: unknown): void {
  const id = /\[\[XM-([0-9a-f]+)/.exec(turn.input.text)?.[1] ?? ''
  turn.complete(`好的\n[[XM-${id}\n${JSON.stringify(value)}\nXM-${id}]]`)
}

describe('teamwork over the hosted chats', () => {
  it('keeps message boundaries for the writer and marks the first text after a tool', async () => {
    const { chats, agents, events, emit } = connect()
    const opened = await agents.openSession({ lease, providerId: 'codex', folder, sessionId: null, access: 'ask-before-writing' })
    if (!opened.ok) throw new Error('not opened')
    await agents.send({ lease, sessionId: opened.sessionId, roundId: 'round-1', text: '写' })
    const [turn] = chats.turns
    const scope = { origin: 'teamwork', sessionRevision: 1, conversationId: opened.sessionId, turnId: turn.turnId, clientRequestId: 'round-1' } as const
    turn.text('先查资料')
    emit({ ...scope, type: 'step', message: { messageId: 'tool-1', turnId: turn.turnId, role: 'tool', content: '读取', status: 'completed', createdAt: new Date().toISOString() } })
    emit({ ...scope, type: 'text', messageId: 'a', delta: '开' })
    emit({ ...scope, type: 'text', messageId: 'a', delta: '头' })
    emit({ ...scope, type: 'reasoning', messageId: 'r', delta: '构思' })
    emit({ ...scope, type: 'text', messageId: 'b', delta: '结尾' })
    turn.complete('结尾')
    expect(events.slice(1)).toMatchObject([
      { type: 'text', messageId: 'a', delta: '开', afterTool: true },
      { type: 'text', messageId: 'a', delta: '头', afterTool: false },
      { type: 'text', messageId: 'b', delta: '结尾', afterTool: false },
      { type: 'round-completed', text: '结尾' },
    ])
  })

  it('runs from the plan to the summary', async () => {
    const { chats, agents } = connect(async (turn) => {
      const { text } = turn.input
      if (text.startsWith('请把下面这件事拆成')) finish(turn, { title: '周报', main: 1, tasks: [{ title: '甲', goal: '写', requirements: ['写'], steps: ['写'], reads: [], writes: ['甲.md'], after: [], provider: 'codex' }] })
      else if (text.startsWith('请检查')) finish(turn, { passed: true, summary: '好' })
      else if (text.startsWith('几项任务都结束了')) finish(turn, { summary: ['完成。'] })
      else {
        const target = path.join(folder, '甲.md')
        const answer = await turn.askApproval({ writeTargets: [{ absolutePath: target, change: 'create' }] })
        if (answer?.decision === 'allow-once') fs.writeFileSync(target, '内容')
        finish(turn, { summary: '写好了' })
      }
    })
    const rollback = createTaskRollbackService({ rootDirectory: path.join(base, 'rollback'), getLease: () => lease, trashItem: async () => undefined })
    const teamwork = createTeamworkService({ rootDirectory: path.join(base, 'teamwork'), getLease: () => lease, agents, recorder: rollback.recorder, resolveProject: async () => ({ folder, displayName: '项目' }) })
    async function until(status: TeamworkSnapshot['status']): Promise<TeamworkSnapshot> {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const result = await teamwork.domain.getByConversation({ conversationId: 'c' })
        if (result.ok && result.data?.status === status) return result.data
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      throw new Error(`never ${status}`)
    }
    await teamwork.domain.create({ clientRequestId: 'r', conversationId: 'c', projectId: 'p', coordinatorProviderId: 'claude', permissionMode: 'ask', text: '写周报' })
    const ready = await until('awaiting-start')
    await teamwork.domain.start({ teamworkId: ready.teamworkId, revision: ready.revision })
    const done = await until('completed')
    expect(done.summary).toEqual(['完成。'])
    expect(fs.readFileSync(path.join(folder, '甲.md'), 'utf8')).toBe('内容')
    expect(chats.turns).toHaveLength(4)
    expect(chats.turns.every(({ input }) => input.permission === 'ask-every-write' && input.lease.sessionRevision === 1)).toBe(true)
    expect(chats.opened()[1].providerId).toBe('codex')
    await teamwork.dispose()
  })

  it('refuses a write without exact files and passes a cut request on as incomplete', async () => {
    const { chats, agents, events } = connect()
    const opened = await agents.openSession({ lease, providerId: 'claude', folder, sessionId: null, access: 'ask-before-writing' })
    if (!opened.ok) throw new Error('not opened')
    await agents.send({ lease, sessionId: opened.sessionId, roundId: 'round-1', text: '写' })
    const [turn] = chats.turns
    expect(await turn.askApproval({ approval: { kind: 'edit-file' }, writeTargets: null })).toMatchObject({ decision: 'deny' })
    expect(events).toEqual([])
    void turn.askApproval({ approval: { kind: 'command', command: 'npm run', complete: false } })
    await new Promise((resolve) => setImmediate(resolve))
    expect(events).toMatchObject([{ type: 'approval-requested', roundId: 'round-1', action: { kind: 'command', command: 'npm run' }, incomplete: true }])
  })

  it('passes on a deletion with exact files as files, and nothing that mixes in other changes', async () => {
    const { chats, agents, events } = connect()
    const opened = await agents.openSession({ lease, providerId: 'codex', folder, sessionId: null, access: 'ask-before-writing' })
    if (!opened.ok) throw new Error('not opened')
    await agents.send({ lease, sessionId: opened.sessionId, roundId: 'round-1', text: '删' })
    const [turn] = chats.turns
    const removed = { absolutePath: path.join(folder, '甲.md'), change: 'delete' } as const
    const mixed = [removed, { absolutePath: path.join(folder, '乙.md'), change: 'modify' }] as const
    expect(await turn.askApproval({ approval: { kind: 'delete-file', complete: true }, writeTargets: null, fileChanges: mixed })).toMatchObject({ decision: 'deny' })
    expect(events).toEqual([])
    void turn.askApproval({ approval: { kind: 'delete-file', complete: true }, writeTargets: null, fileChanges: [removed] })
    await new Promise((resolve) => setImmediate(resolve))
    expect(events).toMatchObject([{ type: 'approval-requested', incomplete: false, action: { kind: 'files', files: [{ path: removed.absolutePath, operation: 'delete' }] } }])
  })

  it('refuses a deletion without exact files by itself, but not for ever', async () => {
    const { chats, agents, events } = connect()
    const opened = await agents.openSession({ lease, providerId: 'codex', folder, sessionId: null, access: 'ask-before-writing' })
    if (!opened.ok) throw new Error('not opened')
    await agents.send({ lease, sessionId: opened.sessionId, roundId: 'round-1', text: '写' })
    const [turn] = chats.turns
    const removal = { approval: { kind: 'edit-file', complete: false }, writeTargets: null, fileChanges: [{ absolutePath: path.join(folder, '甲.md'), change: 'delete' }] } as const
    for (let time = 0; time < 5; time += 1) expect(await turn.askApproval(removal)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('命令') })
    expect(events).toEqual([])
    void turn.askApproval(removal)
    await new Promise((resolve) => setImmediate(resolve))
    expect(events).toMatchObject([{ type: 'approval-requested', incomplete: true }])
  })

  it('says when an allowed action is over, and whether the tool has gone', async () => {
    const { chats, agents, events, emit } = connect()
    const opened = await agents.openSession({ lease, providerId: 'codex', folder, sessionId: null, access: 'ask-before-writing' })
    if (!opened.ok) throw new Error('not opened')
    await agents.send({ lease, sessionId: opened.sessionId, roundId: 'round-1', text: '写' })
    const [turn] = chats.turns
    function step(status: 'running' | 'completed', awaitingApproval: boolean, requestId?: string): void {
      emit({
        type: 'step', origin: 'teamwork', sessionRevision: 1, conversationId: opened.ok ? opened.sessionId : '', turnId: turn.turnId, clientRequestId: 'round-1',
        message: { messageId: 'step-1', activity: { status, awaitingApproval } } as never, ...(requestId ? { requestId } : {}),
      })
    }
    step('running', true, 'request-1')
    step('running', false)
    expect(events).toEqual([])
    step('completed', false)
    step('completed', false)
    expect(events).toEqual([{ type: 'action-finished', sessionId: opened.sessionId, roundId: 'round-1', approvalId: 'request-1' }])
    turn.complete('好')
    expect(events.at(-1)).toMatchObject({ type: 'round-completed', toolClosed: true })
  })

  it('knows that Codex on Windows reads through commands', async () => {
    const reading = async (platform: NodeJS.Platform) => (await connect(undefined, platform).agents.listProviders()).filter(({ readsByCommand }) => readsByCommand).map(({ providerId }) => providerId)
    expect(await reading('win32')).toEqual(['codex'])
    expect(await reading('darwin')).toEqual([])
  })

  it('keeps apart what was not sent, what is unknown and what belongs to another login', async () => {
    const { chats, agents } = connect()
    const opened = await agents.openSession({ lease, providerId: 'codex', folder, sessionId: null, access: 'read-only' })
    if (!opened.ok) throw new Error('not opened')
    chats.failNextSend('unknown')
    expect(await agents.send({ lease, sessionId: opened.sessionId, roundId: 'a', text: '一' })).toEqual({ outcome: 'unknown' })
    chats.failNextSend('not-sent')
    expect(await agents.send({ lease, sessionId: opened.sessionId, roundId: 'b', text: '二' })).toEqual({ outcome: 'not-sent', failure: 'service-unreachable' })
    chats.changeLease({ ...lease, userId: 8 })
    expect(await agents.send({ lease, sessionId: opened.sessionId, roundId: 'c', text: '三' })).toMatchObject({ outcome: 'not-sent' })
    expect(chats.turns).toHaveLength(0)
  })

  it('opens a new conversation only when the old one is really gone', async () => {
    const { agents } = connect()
    expect(await agents.openSession({ lease, providerId: 'codex', folder, sessionId: 'gone', access: 'read-only' })).toMatchObject({ ok: true, resumed: false })
    expect(await agents.openSession({ lease: { ...lease, sessionRevision: 2 }, providerId: 'codex', folder, sessionId: 'gone', access: 'read-only' })).toMatchObject({ ok: false })
  })

  it.each([
    ['TOOL_NOT_INSTALLED', '未安装'],
    ['TOOL_NOT_CONFIGURED', '未完成配置'],
    ['SUBSCRIPTION_LIMIT', '订阅额度暂不可用，请检查订阅或调整扣费顺序'],
    ['CHAT_ALLOWANCE_LIMIT', '对话密钥'],
    ['PROVIDER_RESPONSE_FAILED', '回答中断'],
  ] as const)('describes %s on the failed plan without guessing a network or process failure', (code, detail) => {
    expect(describePlanFailure(classifyChatFailure(code, true), false)).toContain(detail)
  })

  it('keeps actionable account and key guidance when the machine happens to be offline', () => {
    const reason = describePlanFailure(classifyChatFailure('TOOL_NOT_CONFIGURED', false), false)
    expect(reason).toMatch(/账号.*开通.*密钥/)
    expect(classifyChatFailure('CHAT_ALLOWANCE_LIMIT', false)).toBe('chat-allowance-limit')
    expect(classifyChatFailure('SUBSCRIPTION_LIMIT', false)).toBe('subscription-limit')
    expect(classifyChatFailure('MODEL_TEMPORARILY_UNAVAILABLE', false)).toBe('model-unavailable')
  })

  it('tells the customer network from a service that does not answer', () => {
    expect(classifyChatFailure('NETWORK_ERROR', false)).toBe('local-network-offline')
    expect(classifyChatFailure('NETWORK_ERROR', true)).toBe('service-unreachable')
    expect(classifyChatFailure('INSUFFICIENT_BALANCE', true)).toBe('insufficient-balance')
  })

  it('distinguishes a refused model from an unreachable provider or an empty balance', () => {
    expect(classifyChatFailure('MODEL_TEMPORARILY_UNAVAILABLE', true)).toBe('model-unavailable')
    expect(classifyChatFailure('MODEL_UNAVAILABLE', true)).toBe('model-unavailable')
    expect(classifyChatFailure('PROVIDER_UNAVAILABLE', true)).toBe('no-available-account')
    expect(classifyChatFailure('INSUFFICIENT_BALANCE', false)).toBe('insufficient-balance')
  })

  it('keeps a Codex conversation in use separate from both network and unknown failures', () => {
    expect(classifyChatFailure('CONVERSATION_IN_USE', true)).toBe('conversation-in-use')
    expect(classifyChatFailure('CONVERSATION_IN_USE', false)).toBe('conversation-in-use')
  })
})
