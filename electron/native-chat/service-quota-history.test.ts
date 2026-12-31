import path from 'node:path'
import { pathToFileURL } from 'node:url'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatConversationDetail, ChatMessageRecord } from '../ui-bridge/core/chat-contract'
import { readCodexTurn } from './history/codex'
import { createClaudeTranscriptParser } from './history/claude'
import { createDeepSeekTranscriptParser } from './history/deepseek'
import { buildHistoryPathScope } from './history/transcript'
import type { HistoryMessageRecord } from './history/types'
import { decodeNativeChatIndex, encodeNativeChatIndex } from './service-index-codec'
import { createNativeChatQuestionLog } from './service-question-log'
import type { NativeChatHistory } from './service-rooms'
import { take } from './service-scope'
import { account, cleanUpServices, fixture } from './service.test-support'
import { mapErrorToNativeChatError, toChatUiError } from './types'

afterEach(cleanUpServices)

const scope = buildHistoryPathScope(['/project'], '/home')
const words = '帮我整理这段文字'
const raw = 'private upstream detail'
const balance = mapErrorToNativeChatError({
  statusCode: 403, error: { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' },
}, { quotaContext: { siteId: 'xm' } })
const apiBalance = mapErrorToNativeChatError({
  statusCode: 403, error: { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' },
}, { quotaContext: { siteId: 'api' } })
const key = mapErrorToNativeChatError({ code: 'CHAT_ALLOWANCE_LIMIT' }, { quotaContext: { siteId: 'xm', keyTail: '9Ab2' } })
const subscription = mapErrorToNativeChatError({ code: 'SUBSCRIPTION_LIMIT' })
const unavailable = mapErrorToNativeChatError({ statusCode: 402, message: raw })

function codex(id: string, status: 'completed' | 'failed' | 'interrupted' | 'question', progress?: 'step' | 'partial', text = words) {
  const items = [{ type: 'userMessage', id: 'u', content: [{ type: 'text', text }] }]
  const work = progress === 'step' ? [{ type: 'commandExecution', id: 'step', status: 'completed' }]
    : progress === 'partial' ? [{ type: 'agentMessage', id: 'a', text: '已经整理了前半段' }] : []
  return readCodexTurn({
    id, status: status === 'question' ? 'completed' : status, startedAt: 1_700_000_000,
    error: { message: '用户额度不足, 剩余额度: 0', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } },
    items: status === 'completed' ? [...items, { type: 'agentMessage', id: 'a', text: '已经做完' }] : [...items, ...work],
  }, scope).messages
}

function history(messages: readonly HistoryMessageRecord[], incomplete = false): NativeChatHistory {
  return async (_lease, { limit = 100, beforeMessageId }) => {
    const end = beforeMessageId ? messages.findIndex(message => message.messageId === beforeMessageId) : messages.length
    const start = Math.max(0, end - limit)
    return { ok: true, data: {
      messages: messages.slice(start, end), hasEarlier: start > 0, nextBeforeMessageId: start ? messages[start].messageId : null,
      incomplete, title: null, modelId: null, updatedAt: null,
    } }
  }
}

function completedWithStep(id: string, answer?: 'before' | 'after', lastStep?: 'failed' | 'inProgress') {
  const step = { type: 'commandExecution', id: 'step', status: 'completed', aggregatedOutput: '已检查' }
  const reply = { type: 'agentMessage', id: 'a', text: '已经做完' }
  return readCodexTurn({
    id, status: 'completed', startedAt: 1_700_000_000,
    items: [
      { type: 'userMessage', id: 'u', content: [{ type: 'text', text: words }] },
      ...(answer === 'before' ? [reply] : []), step,
      ...(lastStep ? [{ type: 'commandExecution', id: 'second', status: lastStep }] : []),
      ...(answer === 'after' ? [reply] : []),
    ],
  }, scope).messages
}

describe('interrupted turns after restarting the service', () => {
  const network = mapErrorToNativeChatError({ code: 'NETWORK_ERROR' })
  const start = 1_700_000_000_000

  async function checkNotice(detail: ChatConversationDetail, title: string) {
    const page = path.join(__dirname, '../../xingmang/panels/pages/conversation')
    const { buildTurn, groupTurns } = await import(/* @vite-ignore */ pathToFileURL(path.join(page, 'transcript.ts')).href)
    const { describeStop } = await import(/* @vite-ignore */ pathToFileURL(path.join(page, 'stop-notice.ts')).href)
    const groups = groupTurns(detail.messages)
    const latest = buildTurn(groups.at(-1), { active: false, lastStop: detail })
    expect(latest.finishedAt).toBeUndefined()
    expect(latest.stop).toMatchObject({ reason: detail.lastStopReason, hasProgress: true, requestSent: true })
    expect(describeStop({ ...latest.stop, providerName: 'Codex' })).toMatchObject({
      title, actions: [{ id: 'continue', label: '继续' }],
    })
    if (detail.messages.at(-1)?.historyMissing) {
      const notice = describeStop({ ...latest.stop, providerName: 'Codex' })
      expect(notice.detail).toContain('未读到本轮记录')
      expect(notice.detail).not.toContain('已保留')
    }
    if (groups.length > 1) {
      const first = buildTurn(groups[0], { active: false })
      expect(first.stop).toBeUndefined()
      expect(first.finishedAt).toBeDefined()
      expect(first.answerText).toBe('已经做完')
    }
  }

  it('keeps the interruption on the real last turn when the app closes during a question', async () => {
    const questions = createNativeChatQuestionLog(fixture().root)
    const f = fixture({ defaultScript: { turnId: 'native', deltas: [], requireQuestion: {
      questionId: 'format', questions: [{ id: 'format', question: '用哪种格式？', options: [], allowFreeText: true, multiSelect: false }],
    } } }, { questions, now: () => new Date(start + 350).toISOString() })
    const conversationId = await f.create()
    const sent = take(await f.send(conversationId))
    if (!sent.accepted) throw new Error('Expected the question to be accepted')
    await vi.waitFor(async () => expect((await f.read(conversationId)).pendingRequest?.kind).toBe('question'))
    const snapshot = await f.store.read(account)
    await f.chat.dispose()
    const [note] = await questions.read(account, conversationId)
    expect(note).toMatchObject({ turnId: sent.turnId, question: { state: 'expired' } })
    // Model an exit after the note was flushed but before the turn was settled.
    await f.store.update(account, index => { index.conversations = snapshot.conversations })
    const messages = codex('native', 'interrupted')
    const again = f.build({ history: history(messages) })
    const opened = take(await again.getConversation({ conversationId, limit: 1 }))
    expect(opened.messages).toMatchObject([{
      turnId: 'native', status: 'stopped', stopReason: 'app-restarted', hasProgress: true, requestSent: true,
    }])
    const earlier = take(await again.getConversation({ conversationId, beforeMessageId: opened.messages[0].messageId }))
    expect(earlier.messages).toEqual([messages[0], { ...note, turnId: 'native' }])
    const all = take(await again.getConversation({ conversationId }))
    expect(all.messages).toEqual([...earlier.messages, ...opened.messages])
    await checkNotice(all, '回答已中断')
    expect(f.beginTurn).toHaveBeenCalledOnce()
  })

  it.each(['codex', 'claude', 'dsh'] as const)('keeps a confirmed refusal after a local question in %s history', async provider => {
    const now = new Date(start).toISOString()
    const f = fixture({ defaultScript: { turnId: 'native', deltas: [], emitTurnFailed: balance } }, { now: () => now })
    const conversationId = await f.create(provider)
    const sent = take(await f.chat.sendMessage({ ...f.input(conversationId), text: words }))
    if (!sent.accepted) throw new Error('Expected the question to be accepted')
    await f.idle()
    await f.chat.dispose()
    const questions = createNativeChatQuestionLog(f.root)
    await questions.append(account, conversationId, {
      messageId: 'note', turnId: sent.turnId, role: 'system', content: '', status: 'completed', createdAt: now,
      question: { requestId: 'ask', state: 'answered', items: [{ question: '用哪种格式？', selected: ['表格'] }] },
    })
    const claude = createClaudeTranscriptParser(() => scope)
    const deepseek = createDeepSeekTranscriptParser(scope)
    claude.row({ type: 'user', uuid: 'uuid-1', message: { role: 'user', content: words }, timestamp: now })
    deepseek.row({ type: 'turn/start', data: { turn: 1 }, time: now })
    deepseek.row({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: words }] }, time: now })
    const messages = provider === 'codex' ? codex('native', 'interrupted') : (provider === 'claude' ? claude : deepseek).finish().messages
    const again = f.build({ history: history(messages), questions })
    const opened = take(await again.getConversation({ conversationId }))
    const summary = { runState: 'failed', lastStopReason: 'insufficient-balance', lastStopRequestSent: true }
    expect(opened).toMatchObject(summary)
    expect(opened.messages.filter(message => message.question)).toMatchObject([{ messageId: 'note', turnId: messages[0].turnId }])
    expect(opened.messages.at(-1)).toMatchObject({ failure: toChatUiError(balance), requestSent: true })
    expect(take(await again.listConversations()).items[0]).toMatchObject(summary)
  })

  it('keeps a question loaded on the previous page in the interrupted turn and preserves the retry warning', async () => {
    const f = fixture({ defaultScript: { turnId: 'native', deltas: [], emitTurnFailed: network } }, {
      now: () => new Date(start + 2_000).toISOString(),
    })
    const conversationId = await f.create()
    const sent = take(await f.send(conversationId))
    if (!sent.accepted) throw new Error('Expected the question to be accepted')
    await f.idle()
    await f.chat.dispose()
    const questions = createNativeChatQuestionLog(f.root)
    await questions.append(account, conversationId, {
      messageId: 'asked', turnId: sent.turnId, role: 'system', content: '', status: 'completed',
      createdAt: new Date(start + 500).toISOString(),
      question: { requestId: 'ask', state: 'answered', items: [{ question: '用哪种格式？', selected: ['表格'] }] },
    })
    const messages = codex('native', 'interrupted').map(message => message.role === 'user'
      ? message : { ...message, createdAt: new Date(start + 1_000).toISOString() })
    const again = f.build({ history: history(messages), questions })
    const newest = take(await again.getConversation({ conversationId, limit: 1 }))
    expect(newest.messages.at(-1)).toMatchObject({ stopReason: 'network-disconnected', hasProgress: false, requestSent: true })
    take(await again.getConversation({ conversationId, beforeMessageId: newest.messages[0].messageId }))
    const opened = take(await again.getConversation({ conversationId }))
    expect(opened.messages.map(message => message.turnId)).toEqual(['native', 'native', 'native'])
    expect(opened.messages[1].messageId).toBe('asked')
    expect(opened.messages[2]).toEqual(newest.messages[0])
  })

  it('stores only a validated Codex turn fingerprint and can still read an older receipt', async () => {
    const f = fixture({ defaultScript: { turnId: 'private-native-turn', deltas: [], emitTurnFailed: network } })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    const index = await f.store.read(account)
    const encoded = encodeNativeChatIndex(account, index)
    expect(encoded).not.toContain('private-native-turn')
    const receipt = index.conversations[0].receipts[0]
    expect(receipt).toMatchObject({ nativeTurnDigest: expect.stringMatching(/^[0-9a-f]{64}$/) })
    for (const bad of ['private-native-turn', 'a'.repeat(65), 'a'.repeat(63), 'Z'.repeat(64), 1]) {
      Object.assign(receipt, { nativeTurnDigest: bad })
      expect(() => encodeNativeChatIndex(account, index)).toThrow('对话记录有误')
    }
    Reflect.deleteProperty(receipt, 'nativeTurnDigest')
    expect(decodeNativeChatIndex(account, encodeNativeChatIndex(account, index))).toEqual(index)
  })

  it.each(['xm', 'api'] as const)('keeps a disconnect on %s after work alone but clears it for a real answer in the same turn', async siteId => {
    const f = fixture({ defaultScript: {
      turnId: 'alpha', deltas: [], emitTurnFailed: network,
      actions: [{ actionId: 'step', actionType: 'commandExecution', title: '检查文件', status: 'completed' }],
    } }, { now: () => new Date(start + 5_000).toISOString() })
    if (siteId !== account.siteId) await f.switchTo({ ...account, siteId })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    const summary = { lastStopReason: 'network-disconnected', lastStopHasProgress: true, lastStopRequestSent: true }
    expect(await f.read(conversationId)).toMatchObject(summary)
    await f.chat.dispose()
    for (const step of [undefined, 'failed', 'inProgress'] as const) {
      for (const answer of [undefined, 'before', 'after'] as const) {
        const messages = completedWithStep('alpha', answer, step)
        for (const limit of [1, 100]) {
          const again = f.build({ history: history(messages) })
          const opened = take(await again.getConversation({ conversationId, limit }))
          expect(opened.messages).toEqual(messages.slice(-limit))
          if (answer) {
            expect(opened.lastStopReason).toBeNull()
            continue
          }
          expect(opened).toMatchObject(summary)
          await checkNotice(opened, '网络连接已断开')
          if (limit === 1) {
            const prev = take(await again.getConversation({ conversationId, beforeMessageId: opened.messages[0].messageId }))
            expect(prev.messages).toEqual(messages.slice(0, -1))
            expect(take(await again.listConversations()).items[0]).toMatchObject(summary)
          }
        }
      }
    }
    expect(f.beginTurn).toHaveBeenCalledOnce()
  })

  it.each([
    ['xm', 'app-restarted', 70_000], ['api', 'network-disconnected', 70_000],
    ['api', 'app-restarted', 300], ['xm', 'network-disconnected', 300],
  ] as const)('keeps the missing second turn separate on %s after %s with a gap of %i ms', async (siteId, reason, gap) => {
    let time = start
    const f = fixture({ scriptsByRequestId: {
      first: { turnId: 'first-native', deltas: ['已经做完'] },
      second: { turnId: 'second-native', deltas: [], ...(reason === 'network-disconnected' ? { emitTurnFailed: network } : {
        requireApproval: { approvalId: 'ask', toolName: 'bash', summary: '查看状态', arguments: {}, allowedDecisions: ['deny'] },
      }) },
    } }, { now: () => new Date(time).toISOString() })
    const lease = { ...account, siteId }
    if (siteId !== account.siteId) await f.switchTo(lease)
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    time += gap
    const sent = take(await f.send(conversationId, 'second'))
    if (!sent.accepted) throw new Error('Expected the second question to be accepted')
    if (reason === 'network-disconnected') await f.idle()
    const snapshot = await f.store.read(lease)
    expect(snapshot.conversations[0].receipts[0]).not.toHaveProperty('nativeTurnDigest')
    if (reason === 'app-restarted') expect(snapshot.conversations[0].activeTurnId).toBe(sent.turnId)
    await f.chat.dispose()
    // Restore the durable snapshot as it was before a clean shutdown could stop the turn.
    await f.store.update(lease, index => { index.conversations = snapshot.conversations })
    const first = codex('first-native', 'completed')
    const again = f.build({ history: history(first) })
    expect(take(await again.listConversations()).items[0].lastStopReason).toBe(reason)
    const opened = take(await again.getConversation({ conversationId, limit: 1 }))
    expect(opened.lastStopReason).toBe(reason)
    expect(opened.messages).toMatchObject([{ turnId: sent.turnId, status: 'stopped', stopReason: reason }])
    const prev = take(await again.getConversation({ conversationId, beforeMessageId: opened.messages[0].messageId }))
    expect(prev.messages).toEqual(first)
    const all = take(await again.getConversation({ conversationId }))
    expect(all.messages).toEqual([...first, ...opened.messages])
    await checkNotice(all, reason === 'app-restarted' ? '回答已中断' : '网络连接已断开')
    expect(take(await again.sendMessage(f.input(conversationId, 'second')))).toEqual(sent)
    const later = f.build({ history: history([...first, ...codex('second-native', 'completed')]) })
    expect(take(await later.getConversation({ conversationId, limit: 1 })).lastStopReason).toBeNull()
    if (gap === 70_000) {
      await f.store.update(lease, index => { delete index.conversations[0].receipts[1].nativeTurnDigest })
      const older = f.build({ history: history(first) })
      expect(take(await older.getConversation({ conversationId })).messages).toEqual(all.messages)
    }
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
  })

  async function stopSecondTurn(progress: boolean, panelSite?: 'xm' | 'api') {
    let time = start
    const f = fixture({ scriptsByRequestId: {
      first: { turnId: 'first-native', deltas: ['已经做完'] },
      second: { turnId: 'second-native', delayMs: 60_000 },
    } }, { now: () => new Date(time).toISOString() })
    if (panelSite && panelSite !== account.siteId) await f.switchTo({ ...account, siteId: panelSite })
    const conversationId = await f.create()
    const firstText = '写甲的说明'
    const secondText = '核对乙的字数'
    take(await f.chat.sendMessage({ ...f.input(conversationId), text: firstText }))
    await f.idle()
    time += 75_000
    f.hasForwarded.mockReturnValue(progress)
    const options = path.join(__dirname, '../../xingmang/panels/host/chat/provider-options.ts')
    const { toExplicitOptions } = await import(/* @vite-ignore */ pathToFileURL(options).href)
    const choices = panelSite ? toExplicitOptions(await f.read(conversationId)) : {}
    const sent = take(await f.chat.sendMessage({ ...f.input(conversationId, 'second'), ...choices, text: secondText }))
    if (!sent.accepted) throw new Error('Expected the second question to be accepted')
    if (progress) {
      const tool = f.operations.at(-1)!
      const { nativeSessionId, requestId } = tool.getCalls().sendMessage[0]
      tool.emitEvent({ type: 'text-delta', nativeSessionId, requestId, turnId: 'second-native', delta: '已经核对了前半段' })
    }
    take(await f.chat.stopTurn({ conversationId, turnId: sent.turnId }))
    await f.idle()
    expect(await f.read(conversationId)).toMatchObject({
      lastStopReason: 'user-stopped', lastStopHasProgress: progress, lastStopRequestSent: progress,
    })
    await f.chat.dispose()
    const panel = path.join(__dirname, '../../xingmang/panels/host/code/take-up.ts')
    const { decideTakeUp } = await import(/* @vite-ignore */ pathToFileURL(panel).href)
    const first = codex('first-native', 'completed', undefined, firstText)
    const second = codex('second-native', 'interrupted', progress ? 'partial' : undefined, secondText)
    return { f, conversationId, sent, first, second, secondText, decideTakeUp }
  }

  it.each([false, true])('only takes up the manually stopped Codex turn after reopening (progress: %s)', async progress => {
    const { f, conversationId, sent, first, second, secondText, decideTakeUp } = await stopSecondTurn(progress)
    const retained = f.build({ history: history([...first, ...second]) })
    const known = take(await retained.getConversation({ conversationId }))
    expect(known.messages.at(-1)).toMatchObject({ turnId: 'second-native', stopReason: 'user-stopped', hasProgress: progress })
    expect(decideTakeUp({ detail: known }, progress)).toEqual(progress ? { kind: 'continue' } : { kind: 'retry', turnId: 'second-native' })
    const missing = f.build({ history: history(first) })
    const all = take(await missing.getConversation({ conversationId }))
    const newest = take(await missing.getConversation({ conversationId, limit: 1 }))
    expect.soft(decideTakeUp({ detail: all }, progress)).toEqual({ kind: 'look' })
    expect.soft(newest.lastStopHasProgress).toBe(progress)
    expect.soft(newest.messages).toMatchObject([{
      turnId: sent.turnId, role: 'system', stopReason: 'user-stopped', historyMissing: true, hasProgress: progress, requestSent: progress,
    }])
    expect.soft(all.messages).toEqual([...first, ...newest.messages])
    const completed = f.build({ history: history([...first, ...codex('second-native', 'completed', undefined, secondText)]) })
    const answered = take(await completed.getConversation({ conversationId }))
    expect.soft(answered.lastStopReason).toBeNull()
    expect.soft(decideTakeUp({ detail: answered }, progress)).toEqual({ kind: 'look' })
    // A later turn in the native tool must not inherit the second turn's permission to retry.
    for (const status of ['interrupted', 'question'] as const) {
      const third = codex('third-native', status, undefined, '核对丙的字数')
      const later = f.build({ history: history([...first, ...second, ...third]) })
      const other = take(await later.getConversation({ conversationId }))
      expect.soft(other.messages.slice(0, -third.length)).toEqual(known.messages)
      expect.soft(other.messages.slice(-third.length)).toEqual(third)
      expect.soft(other).toMatchObject({ lastStopReason: null, lastStopHasProgress: false, lastStopRequestSent: false })
      expect.soft(decideTakeUp({ detail: other }, progress)).toEqual({ kind: 'look' })
    }
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('requires a complete match for a manually stopped Codex turn in an old index (progress: %s)', async progress => {
    const { f, conversationId, sent, first, second, decideTakeUp } = await stopSecondTurn(progress)
    await f.store.update(account, index => { delete index.conversations[0].receipts[1].nativeTurnDigest })
    const old = f.build({ history: history(first) })
    expect(take(await old.getConversation({ conversationId })).messages.at(-1)).toMatchObject({ historyMissing: true, turnId: sent.turnId })
    const partial = f.build({ history: history(first.slice(0, 1), true) })
    const unverified = take(await partial.getConversation({ conversationId }))
    expect(decideTakeUp({ detail: unverified }, progress)).toEqual({ kind: 'look' })
    const matched = f.build({ history: history([...first, ...second]) })
    expect(decideTakeUp({ detail: take(await matched.getConversation({ conversationId })) }, progress))
      .toEqual(progress ? { kind: 'continue' } : { kind: 'retry', turnId: 'second-native' })
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['xm', false], ['xm', true], ['api', false], ['api', true],
  ] as const)('does not take up a different last question with the same turn count on %s (progress: %s)', async (siteId, progress) => {
    const { f, conversationId, sent, first, second, secondText, decideTakeUp } = await stopSecondTurn(progress, siteId)
    const lease = { ...account, siteId }
    await f.store.update(lease, index => { delete index.conversations[0].receipts[1].nativeTurnDigest })
    expect(JSON.parse(encodeNativeChatIndex(lease, await f.store.read(lease))).version).toBe(4)
    const other = codex('other-native', 'interrupted', progress ? 'partial' : undefined, '核对丙的字数')
    const again = f.build({ history: history([...first, ...other]) })
    const opened = take(await again.getConversation({ conversationId }))
    expect.soft(decideTakeUp({ detail: opened }, progress)).toEqual({ kind: 'look' })
    expect.soft(opened.messages.slice(0, -1)).toEqual([...first, ...other])
    expect.soft(opened.messages.at(-1)).toMatchObject({
      turnId: sent.turnId, historyMissing: true, hasProgress: progress, requestSent: progress,
    })
    const last = take(await again.getConversation({ conversationId, limit: 1 }))
    expect.soft(decideTakeUp({ detail: last }, progress)).toEqual({ kind: 'look' })
    // Neither the number of turns nor a partial answer proves which question was stopped.
    const duplicate = codex('other-native', 'completed', undefined, secondText)
    const repeated = f.build({ history: history([...duplicate, ...second]) })
    expect.soft(decideTakeUp({ detail: take(await repeated.getConversation({ conversationId })) }, progress)).toEqual({ kind: 'look' })
    const original = f.build({ history: history([...first, ...second]) })
    expect(decideTakeUp({ detail: take(await original.getConversation({ conversationId })) }, progress))
      .toEqual(progress ? { kind: 'continue' } : { kind: 'retry', turnId: 'second-native' })
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
  })

  it('offers continue when the tool exited before its saved step reached the live stream', async () => {
    const f = fixture({ defaultScript: {
      turnId: 'native', deltas: [], emitTurnFailed: mapErrorToNativeChatError({ code: 'TOOL_EXITED' }),
    } }, { now: () => new Date(start + 5_000).toISOString() })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    expect((await f.read(conversationId)).lastStopHasProgress).toBe(false)
    await f.chat.dispose()
    for (const limit of [1, 100]) {
      const again = f.build({ history: history(completedWithStep('native')) })
      const opened = take(await again.getConversation({ conversationId, limit }))
      expect(opened.lastStopReason).toBe('tool-exited')
      await checkNotice(opened, '回答已中断')
      expect(take(await again.listConversations()).items[0].lastStopHasProgress).toBe(true)
    }
    expect(f.beginTurn).toHaveBeenCalledOnce()
  })

  it.each([
    ['NETWORK_ERROR', 'network-disconnected'], ['TOOL_EXITED', 'tool-exited'], ['CONTEXT_FULL', 'context-full'],
  ] as const)('distinguishes the previous reply from a completed second turn after %s, including older receipts', async (code, reason) => {
    let time = start
    const f = fixture({ scriptsByRequestId: {
      first: { turnId: 'first-native', deltas: ['已经做完'] },
      second: { turnId: 'second-native', deltas: [], emitTurnFailed: mapErrorToNativeChatError({ code }) },
    } }, { now: () => new Date(time).toISOString() })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    time += 75_000
    const sent = take(await f.send(conversationId, 'second'))
    if (!sent.accepted) throw new Error('Expected the second question to be accepted')
    await f.idle()
    await f.chat.dispose()
    const first = codex('first-native', 'completed')
    const both = [...first, ...readCodexTurn({
      id: 'second-native', startedAt: start / 1000 + 70, completedAt: start / 1000 + 77, status: 'completed',
      items: [{ type: 'userMessage', id: 'u', content: [{ type: 'text', text: words }] },
        { type: 'agentMessage', id: 'a', text: '第二问也答完了' }],
    }, scope).messages]
    for (const legacy of [false, true]) {
      if (legacy) await f.store.update(account, index => { delete index.conversations[0].receipts[1].nativeTurnDigest })
      for (const limit of [1, 100]) {
        const completed = f.build({ history: history(both) })
        const answered = take(await completed.getConversation({ conversationId, limit }))
        expect.soft(answered.lastStopReason).toBeNull()
        expect.soft(answered.messages).toEqual(both.slice(-limit))
        const missing = f.build({ history: history(first) })
        expect(take(await missing.listConversations()).items[0].lastStopReason).toBe(reason)
        const opened = take(await missing.getConversation({ conversationId, limit }))
        expect.soft(opened.lastStopReason).toBe(reason)
        expect.soft(opened.messages.at(-1)).toMatchObject({
          turnId: sent.turnId, stopReason: reason, historyMissing: true, requestSent: true,
        })
        expect(take(await missing.sendMessage(f.input(conversationId, 'second')))).toEqual(sent)
      }
    }
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
  })

  it.each(['answer', 'step', 'question'] as const)('keeps a local question on its native turn with a final %s', async ending => {
    const f = fixture({ defaultScript: { turnId: 'native', deltas: [], emitTurnFailed: network } },
      { now: () => new Date(start + 1_000).toISOString() })
    const conversationId = await f.create()
    const sent = take(await f.send(conversationId))
    if (!sent.accepted) throw new Error('Expected an accepted turn')
    await f.idle()
    await f.chat.dispose()
    const questions = createNativeChatQuestionLog(f.root)
    await questions.append(account, conversationId, {
      messageId: 'asked', turnId: sent.turnId, role: 'system', content: '', status: 'completed',
      createdAt: new Date(start + 350).toISOString(),
      question: { requestId: 'format', state: 'answered', items: [{ question: '用哪种格式？', selected: ['表格'] }] },
    })
    const messages = ending === 'step' ? completedWithStep('native') : codex('native', ending === 'answer' ? 'completed' : 'question')
    for (const limit of [1, 100]) {
      const again = f.build({ history: history(messages), questions })
      const newest = take(await again.getConversation({ conversationId, limit }))
      expect(newest.lastStopReason).toBe(ending === 'answer' ? null : 'network-disconnected')
      if (limit === 1) take(await again.getConversation({ conversationId, beforeMessageId: newest.messages[0].messageId }))
      const all = take(await again.getConversation({ conversationId }))
      expect(all.messages.filter(message => message.question)).toMatchObject([{ messageId: 'asked', turnId: 'native' }])
      expect(all.messages[0].role).toBe('user')
      if (ending !== 'question') expect(all.messages.at(-1)).toEqual(messages.at(-1))
      if (ending === 'step') await checkNotice(all, '网络连接已断开')
      if (ending === 'question') expect(all.lastStopHasProgress).toBe(false)
    }
  })

  it('keeps a question in the first of two turns in the same second on every page size', async () => {
    const f = fixture({ scriptsByRequestId: {
      first: { turnId: 'first-native', deltas: ['已经做完'] },
      second: { turnId: 'second-native', deltas: [], emitTurnFailed: network },
    } }, { now: () => new Date(start + 500).toISOString() })
    const conversationId = await f.create()
    const sent = take(await f.send(conversationId))
    if (!sent.accepted) throw new Error('Expected an accepted turn')
    await f.idle()
    take(await f.send(conversationId, 'second'))
    await f.idle()
    await f.chat.dispose()
    const questions = createNativeChatQuestionLog(f.root)
    await questions.append(account, conversationId, {
      messageId: 'first-ask', turnId: sent.turnId, role: 'system', content: '', status: 'completed',
      createdAt: new Date(start + 350).toISOString(),
      question: { requestId: 'ask', state: 'answered', items: [{ question: '用哪种格式？', selected: ['表格'] }] },
    })
    const messages = [...codex('first-native', 'completed'), ...codex('second-native', 'completed')]
    for (const limit of [1, 2, 3, 100]) {
      const again = f.build({ history: history(messages), questions })
      const collected: ChatMessageRecord[] = []
      let beforeMessageId: string | undefined
      do {
        const page = take(await again.getConversation({ conversationId, limit, beforeMessageId }))
        collected.unshift(...page.messages)
        beforeMessageId = page.historyPagination?.nextBeforeMessageId ?? undefined
      } while (beforeMessageId && collected.length < 10)
      expect(collected.map(message => message.messageId)).toEqual(['first-native:u', 'first-ask', 'first-native:a', 'second-native:u', 'second-native:a'])
      expect(collected[1].turnId).toBe('first-native')
    }
    const later = f.build({ history: history([...messages, ...codex('external', 'completed')]) })
    const latest = take(await later.getConversation({ conversationId, limit: 1 }))
    expect(latest.lastStopReason).toBeNull()
    expect(latest.messages).toMatchObject([{ turnId: 'external', content: '已经做完' }])
  })

  it('recognizes an external reply in the same second even on a one-message page with one receipt', async () => {
    const f = fixture({ defaultScript: { turnId: 'native', deltas: [], emitTurnFailed: network } },
      { now: () => new Date(start + 350).toISOString() })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    await f.chat.dispose()
    const messages = [...codex('native', 'interrupted'), ...codex('external', 'completed')]
    for (const limit of [1, 100]) {
      const again = f.build({ history: history(messages) })
      const opened = take(await again.getConversation({ conversationId, limit }))
      expect(opened.lastStopReason).toBeNull()
      expect(opened.messages.at(-1)).toEqual(messages.at(-1))
    }
  })

  it('keeps an interrupted Claude reply until another turn was answered in the tool', async () => {
    const now = new Date(start).toISOString()
    const f = fixture({ defaultScript: { turnId: 'native', deltas: [], requireApproval: {
      approvalId: 'ask', toolName: 'bash', summary: '查看状态', arguments: {}, allowedDecisions: ['deny'],
    } } }, { now: () => now })
    const conversationId = await f.create('claude')
    take(await f.send(conversationId))
    const snapshot = await f.store.read(account)
    expect(snapshot.conversations[0].activeTurnId).toBeTruthy()
    await f.chat.dispose()
    await f.store.update(account, index => { index.conversations = snapshot.conversations })
    const claude = createClaudeTranscriptParser(() => scope)
    claude.row({ type: 'user', uuid: 'u', message: { role: 'user', content: words }, timestamp: now })
    claude.row({ type: 'assistant', uuid: 'a', message: { role: 'assistant', content: '先看一下文件' }, timestamp: new Date(start + 3_000).toISOString() })
    const partial = claude.finish().messages
    const next = createClaudeTranscriptParser(() => scope)
    for (const role of ['user', 'assistant']) next.row({
      type: role, uuid: 'next-' + role, message: { role, content: role === 'user' ? '继续' : '好了' },
      timestamp: new Date(start + 10_000).toISOString(),
    })
    const complete = [...partial, ...next.finish().messages]
    for (const limit of [1, 100]) {
      const again = f.build({ history: history(partial) })
      expect(take(await again.listConversations()).items[0].lastStopReason).toBe('app-restarted')
      const opened = take(await again.getConversation({ conversationId, limit }))
      expect(opened.lastStopReason).toBe('app-restarted')
      await checkNotice(opened, '回答已中断')
      const later = f.build({ history: history(complete) })
      expect(take(await later.getConversation({ conversationId, limit })).lastStopReason).toBeNull()
    }
  })

  it('distinguishes an empty file-change ending from an answer followed by a history notice', async () => {
    const f = fixture({ defaultScript: { turnId: 'files', deltas: [], emitTurnFailed: network } })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    expect((await f.read(conversationId)).lastStopHasProgress).toBe(false)
    await f.chat.dispose()
    for (const answered of [false, true]) {
      const { messages } = readCodexTurn({
        id: 'files', status: 'completed', startedAt: start / 1000, items: [
          { type: 'userMessage', id: 'u', content: [{ type: 'text', text: words }] },
          { type: 'fileChange', id: 'edit', status: 'completed', changes: [{ path: '/project/item', kind: { type: 'add' } }] },
          ...(answered ? [{ type: 'agentMessage', id: 'reply', text: '已经做完' }, { type: 'contextCompaction', id: 'notice' }] : []),
        ],
      }, scope)
      for (const limit of [1, 100]) {
        const again = f.build({ history: history(messages) })
        const opened = take(await again.getConversation({ conversationId, limit }))
        expect(opened.messages).toEqual(messages.slice(-limit))
        if (answered) expect(opened.lastStopReason).toBeNull()
        else await checkNotice(opened, '网络连接已断开')
      }
    }
  })
})

describe('verified chat failures after restarting the service', () => {
  it.each([
    ['xm', balance, 'failed', true],
    ['api', apiBalance, 'failed', true],
    ['xm', unavailable, 'interrupted', true],
    ['xm', key, 'question', false],
    ['api', subscription, 'interrupted', true],
    ['api', mapErrorToNativeChatError({ statusCode: 403, error: { type: 'billing_error', message: 'api key 5小时限额已用完' } },
      { quotaContext: { siteId: 'api', keyTail: 'aB29' } }), 'question', true],
    ['xm', mapErrorToNativeChatError({ statusCode: 403, error: { message: '订阅额度不足或未配置订阅: no active subscription' } },
      { quotaContext: { siteId: 'xm' } }), 'failed', true],
  ] as const)('keeps the live decision on %s for %o when history says %s', async (siteId, error, status, forwarded) => {
    const f = fixture({ defaultScript: { turnId: 'native-1', deltas: [], emitTurnFailed: error } })
    if (siteId !== account.siteId) await f.switchTo({ ...account, siteId })
    f.hasForwarded.mockReturnValue(forwarded)
    const conversationId = await f.create()
    const input = { ...f.input(conversationId), text: words }
    const receipt = take(await f.chat.sendMessage(input))
    await f.idle()
    const before = (await f.read(conversationId)).messages.at(-1)
    expect(before?.failure).toEqual(toChatUiError(error))
    await f.chat.dispose()
    const again = f.build({ history: history(codex('native-1', status)) })
    const opened = take(await again.getConversation({ conversationId }))
    expect(opened.messages.at(-1)).toMatchObject({
      turnId: 'native-1', status: 'failed', failure: before!.failure, hasProgress: false, requestSent: forwarded,
    })
    expect(opened.lastStopReason).toBe(error.code === 'INSUFFICIENT_BALANCE' ? 'insufficient-balance' : null)
    expect(opened.lastStopRequestSent).toBe(forwarded)
    expect(take(await again.sendMessage(input))).toEqual(receipt)
    expect(f.operations).toHaveLength(1)
  })

  it.each([
    ['xm', 'step', unavailable, false],
    ['xm', 'partial', unavailable, true],
    ['xm', 'step', balance, true],
    ['api', 'partial', apiBalance, false],
  ] as const)('keeps a recorded %s %s despite a no-progress receipt for %o', async (siteId, progress, error, forwarded) => {
    const f = fixture({ defaultScript: { turnId: 'alpha', deltas: [], emitTurnFailed: error } })
    if (siteId !== account.siteId) await f.switchTo({ ...account, siteId })
    f.hasForwarded.mockReturnValue(forwarded)
    const conversationId = await f.create()
    const input = { ...f.input(conversationId), text: words }
    const receipt = take(await f.chat.sendMessage(input))
    await f.idle()
    expect((await f.read(conversationId)).messages.at(-1)).toMatchObject({
      failure: { code: error === unavailable ? 'MODEL_TEMPORARILY_UNAVAILABLE' : 'INSUFFICIENT_BALANCE' },
      hasProgress: false, requestSent: forwarded,
    })
    await f.chat.dispose()
    const messages = codex('alpha', 'failed', progress)
    const again = f.build({ history: history(messages) })
    // The completed step itself is on an older page. Even the first page must be safe to act on.
    const opened = take(await again.getConversation({ conversationId, limit: 1 }))
    const ending = {
      turnId: 'alpha', status: 'failed', failure: toChatUiError(unavailable), hasProgress: true, requestSent: forwarded,
      content: progress === 'partial' ? '已经整理了前半段' : '',
    }
    const summary = { runState: 'failed', lastStopReason: null, lastStopHasProgress: true, lastStopRequestSent: forwarded }
    expect(opened.messages).toMatchObject([ending])
    expect(opened.messages[0].stopReason).toBeUndefined()
    expect(opened).toMatchObject(summary)
    const earlier = take(await again.getConversation({ conversationId, beforeMessageId: opened.messages[0].messageId }))
    expect(earlier.messages).toEqual(messages.slice(0, -1))
    const all = take(await again.getConversation({ conversationId }))
    expect(all.messages).toMatchObject([...messages.slice(0, -1), ending])
    expect(all).toMatchObject(summary)
    expect(take(await again.listConversations()).items).toMatchObject([summary])
    expect(take(await again.sendMessage(input))).toEqual(receipt)
    expect(f.beginTurn).toHaveBeenCalledOnce()
  })

  it.each([
    ['xm', 'completed'], ['xm', 'failed'], ['xm', 'inProgress'],
    ['api', 'completed'], ['api', 'failed'], ['api', 'inProgress'],
  ] as const)('keeps the interruption on %s across pages after a %s Codex step without an answer', async (siteId, lastStep) => {
    const error = siteId === 'xm' ? balance : apiBalance
    const f = fixture({ defaultScript: {
      turnId: 'alpha', deltas: [], emitTurnFailed: error,
      actions: [{ actionId: 'step', actionType: 'commandExecution', title: '检查文件', status: 'completed' }],
    } })
    if (siteId !== account.siteId) await f.switchTo({ ...account, siteId })
    const conversationId = await f.create()
    const input = { ...f.input(conversationId), text: words }
    const receipt = take(await f.chat.sendMessage(input))
    await f.idle()
    const live = await f.read(conversationId)
    const failure = {
      role: 'system', status: 'failed', failure: toChatUiError(unavailable), hasProgress: true, requestSent: true,
    }
    expect(live.messages.at(-1)).toMatchObject(failure)
    await f.chat.dispose()
    const second = lastStep === 'completed' ? undefined : lastStep
    const messages = completedWithStep('alpha', undefined, second)
    const status = second === 'inProgress' ? 'stopped' : second
    expect(messages).toMatchObject([
      { role: 'user', content: words }, { role: 'tool', status: 'completed', activity: { status: 'completed', output: '已检查' } },
      ...(status ? [{ role: 'tool', status, activity: { status } }] : []),
    ])
    const again = f.build({ history: history(messages) })
    const opened = take(await again.getConversation({ conversationId, limit: 1 }))
    const summary = { runState: 'failed', lastStopReason: null, lastStopHasProgress: true, lastStopRequestSent: true }
    expect(opened.messages).toMatchObject([{ ...failure, turnId: 'alpha' }])
    expect(opened).toMatchObject(summary)
    expect(take(await again.listConversations()).items).toMatchObject([summary])
    const earlier = take(await again.getConversation({ conversationId, beforeMessageId: opened.messages[0].messageId }))
    expect(earlier.messages).toEqual(messages)
    const all = take(await again.getConversation({ conversationId }))
    expect(all.messages).toEqual([...messages, ...opened.messages])
    const full = f.build({ history: history(messages) })
    expect(take(await full.getConversation({ conversationId }))).toMatchObject({ ...summary, messages: all.messages })
    // The window has its own JSX type check. Use its actual stop and action policy here.
    const page = path.join(__dirname, '../../xingmang/panels/pages/conversation')
    const { buildTurn } = await import(/* @vite-ignore */ pathToFileURL(path.join(page, 'transcript.ts')).href)
    const { describeStop } = await import(/* @vite-ignore */ pathToFileURL(path.join(page, 'stop-notice.ts')).href)
    const turn = buildTurn({ turnId: 'alpha', messages: all.messages }, { active: false, lastStop: all })
    expect(turn.finishedAt).toBeUndefined()
    expect(describeStop({ ...turn.stop, providerName: 'Codex' })).toMatchObject({
      title: '回答已中断', actions: [{ id: 'continue', label: '继续' }],
    })
    const plain = messages.map(({ hasProgress: _progress, ...message }) => message)
    const next = codex('beta', 'completed')
    const later = f.build({ history: history([...plain, ...next]) })
    const detail = take(await later.getConversation({ conversationId }))
    expect(detail.messages).toMatchObject([...plain, { ...failure, turnId: 'alpha' }, ...next])
    expect(detail.runState).toBe('idle')
    expect(take(await again.sendMessage(input))).toEqual(receipt)
    expect(f.beginTurn).toHaveBeenCalledOnce()
  })

  it('leaves a real Codex answer and an unrelated turn alone even if only the last step is on the page', async () => {
    const f = fixture({ defaultScript: { turnId: 'alpha', deltas: [], emitTurnFailed: unavailable } })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    await f.chat.dispose()
    for (const messages of [
      completedWithStep('alpha', 'before'), completedWithStep('alpha', 'after'), completedWithStep('elsewhere'),
      completedWithStep('alpha', 'before', 'failed'), completedWithStep('alpha', 'before', 'inProgress'),
      completedWithStep('elsewhere', undefined, 'failed'), completedWithStep('elsewhere', undefined, 'inProgress'),
    ]) {
      const again = f.build({ history: history(messages) })
      const opened = take(await again.getConversation({ conversationId, limit: 1 }))
      expect(opened).toMatchObject({ runState: 'idle', lastStopReason: null, lastStopHasProgress: false })
      expect(opened.messages).toEqual(messages.slice(-1))
      const earlier = take(await again.getConversation({ conversationId, beforeMessageId: opened.messages[0].messageId }))
      expect([...earlier.messages, ...opened.messages]).toEqual(messages)
    }
  })

  it('keeps older failures on their own turns across pages and never marks a later success', async () => {
    const f = fixture({ scriptsByRequestId: {
      first: { turnId: 'alpha', emitTurnFailed: balance, deltas: ['已经开始处理'] },
      second: { turnId: 'beta', emitTurnFailed: subscription, deltas: [] },
      third: { turnId: 'gamma', deltas: ['已经做完'] },
    } })
    const conversationId = await f.create()
    for (const request of ['first', 'second', 'third']) {
      take(await f.send(conversationId, request))
      await f.idle()
      if (request === 'first') {
        const partial = await f.read(conversationId)
        expect(partial.messages.at(-1)).toMatchObject({ failure: toChatUiError(unavailable), hasProgress: true, requestSent: true })
        expect(partial.lastStopReason).toBeNull()
        expect(f.events.find(event => event.type === 'turn-failed')).toMatchObject({
          error: toChatUiError(unavailable), hasProgress: true, requestSent: true,
        })
      }
    }
    await f.chat.dispose()
    const messages = [...codex('alpha', 'failed'), ...codex('beta', 'question'), ...codex('gamma', 'completed')]
    const again = f.build({ history: history(messages) })
    let beforeMessageId: string | undefined
    const seen: ChatMessageRecord[] = []
    do {
      const page = take(await again.getConversation({ conversationId, limit: 1, beforeMessageId }))
      expect(page.lastStopReason).toBeNull()
      expect(page).toMatchObject({ runState: 'idle', lastStopHasProgress: true, lastStopRequestSent: false })
      seen.unshift(...page.messages)
      beforeMessageId = page.historyPagination?.nextBeforeMessageId ?? undefined
    } while (beforeMessageId)
    expect(seen.filter(message => message.failure).map(({ turnId, failure, hasProgress }) => [turnId, failure?.code, hasProgress]))
      .toEqual([['alpha', 'MODEL_TEMPORARILY_UNAVAILABLE', true], ['beta', subscription.code, false]])
    expect(seen.at(-1)).toMatchObject({ status: 'completed', content: '已经做完' })
  })

  it('does not apply a wallet notice to the wrong native turn or a completed answer', async () => {
    const f = fixture({ defaultScript: { turnId: 'alpha', deltas: [], emitTurnFailed: balance } })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    await f.chat.dispose()
    for (const messages of [codex('elsewhere', 'interrupted'), codex('elsewhere', 'failed', 'partial'), codex('alpha', 'completed')]) {
      const again = f.build({ history: history(messages) })
      const opened = take(await again.getConversation({ conversationId }))
      expect(opened.lastStopReason).toBeNull()
      expect(opened.runState).toBe('idle')
      expect(opened.messages).toEqual(messages)
    }
  })

  it('stores only bounded metadata, rejects forged decisions and keeps accounts separate', async () => {
    const f = fixture({ defaultScript: { turnId: 'alpha', deltas: [], emitTurnFailed: key } })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    const index = await f.store.read(account)
    const receipt = index.conversations[0].receipts[0]
    const encoded = encodeNativeChatIndex(account, index)
    expect(encoded).toContain('CHAT_ALLOWANCE_LIMIT')
    expect(encoded).not.toContain(raw)
    expect(encoded).not.toContain(key.customerMessage)
    expect(() => decodeNativeChatIndex({ ...account, siteId: 'api' }, encoded)).toThrow()
    expect((await f.store.read({ ...account, userId: account.userId + 1 })).conversations).toEqual([])
    const quota = receipt.quota!
    expect(quota.failure).toEqual({ code: 'CHAT_ALLOWANCE_LIMIT', keyTail: '9Ab2' })
    expect(JSON.stringify(quota)).not.toContain(f.input(conversationId).text)
    fc.assert(fc.property(fc.string(), value => {
      Object.assign(receipt, { quota: { ...quota, failure: { code: 'CHAT_ALLOWANCE_LIMIT', customerMessage: value } } })
      expect(() => encodeNativeChatIndex(account, index)).toThrow()
    }))
    const unsafe = Object.defineProperty({ code: 'CHAT_ALLOWANCE_LIMIT' }, 'reason', { enumerable: true, get() { throw new Error(raw) } })
    Object.assign(receipt, { quota: { ...quota, failure: unsafe } })
    expect(() => encodeNativeChatIndex(account, index)).toThrow('对话记录有误')
    Object.assign(receipt, { quota: { ...quota, match: { turn: raw } } })
    expect(() => encodeNativeChatIndex(account, index)).toThrow()
  })

  it.each(['claude', 'dsh'] as const)('matches %s by the same question during dispatch when the tool renumbers turns', async provider => {
    const now = '2026-12-28T07:38:00.000Z'
    const f = fixture({ defaultScript: { turnId: 'adapter-only', deltas: [], emitTurnFailed: key } }, { now: () => now })
    const conversationId = await f.create(provider)
    take(await f.chat.sendMessage({ ...f.input(conversationId), text: words }))
    await f.idle()
    await f.chat.dispose()
    const claude = createClaudeTranscriptParser(() => scope)
    const deepseek = createDeepSeekTranscriptParser(scope)
    for (const [number, text, at] of [[1, words, '2026-12-28T07:37:59.000Z'], [2, words, now], [3, '其他问题', now]] as const) {
      claude.row({ type: 'user', uuid: 'uuid-' + number, message: { role: 'user', content: text }, timestamp: at })
      deepseek.row({ type: 'turn/start', data: { turn: number }, time: at })
      deepseek.row({ type: 'user/message', seq: number, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] }, time: at })
    }
    const { messages } = (provider === 'claude' ? claude : deepseek).finish()
    const again = f.build({ history: history(messages) })
    const read = take(await again.getConversation({ conversationId }))
    expect(read.messages.filter(message => message.failure).map(message => [message.turnId, message.failure]))
      .toEqual([[provider === 'claude' ? 'uuid-2' : 'turn-2', toChatUiError(key)]])
    expect(read.lastStopReason).toBeNull()
    const duplicate = messages.filter(message => message.turnId === (provider === 'claude' ? 'uuid-2' : 'turn-2'))
      .map(message => ({ ...message, messageId: 'again-' + message.messageId, turnId: 'ambiguous' }))
    const ambiguous = f.build({ history: history([...messages, ...duplicate]) })
    expect(take(await ambiguous.getConversation({ conversationId })).messages.some(message => message.failure)).toBe(false)
  })

  it('does not attach a wallet notice when the same question in the same second straddles two pages', async () => {
    const now = '2026-12-28T07:38:00.000Z'
    const f = fixture({ defaultScript: { turnId: 'adapter-only', deltas: [], emitTurnFailed: balance } }, { now: () => now })
    const conversationId = await f.create('claude')
    take(await f.chat.sendMessage({ ...f.input(conversationId), text: words }))
    await f.idle()
    await f.chat.dispose()
    const claude = createClaudeTranscriptParser(() => scope)
    // Each stopped turn has a question and an ending. The first question is just beyond the 200-message read.
    for (let i = 0; i <= 100; i++) {
      const content = i === 0 || i === 100 ? words : '其他问题'
      claude.row({ type: 'user', uuid: 'uuid-' + i, message: { role: 'user', content }, timestamp: now })
    }
    const { messages } = claude.finish()
    const again = f.build({ history: history(messages) })
    const newest = take(await again.getConversation({ conversationId, limit: 200 }))
    expect(newest.historyPagination?.hasEarlier).toBe(true)
    const older = take(await again.getConversation({ conversationId, beforeMessageId: newest.messages[0].messageId }))
    expect(older.historyPagination?.hasEarlier).toBe(false)
    expect([...older.messages, ...newest.messages]).toEqual(messages)
    expect(newest.lastStopReason).toBeNull()
    expect(older.lastStopReason).toBeNull()
  })

  it('never uses a recharge action inferred from a pre-index tool error', () => {
    const messages = readCodexTurn({
      id: 'old', status: 'failed', items: [], error: { message: balance.customerMessage },
    }, scope).messages
    expect(messages[0].failure).toMatchObject({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry' })
    expect(messages[0].failure?.customerMessage).not.toContain('充值')
    expect(messages[0].stopReason).toBeUndefined()
  })

  it.each(['claude', 'dsh'] as const)('matches a redacted question in %s history without storing its text', async provider => {
    const now = '2026-12-28T07:38:00.000Z'
    const f = fixture({ defaultScript: { turnId: 'local', deltas: [], emitTurnFailed: key } }, { now: () => now })
    const conversationId = await f.create(provider)
    const text = '解释这段示例 Bearer dummy-input'
    take(await f.chat.sendMessage({ ...f.input(conversationId), text }))
    await f.idle()
    await f.chat.dispose()
    const claude = createClaudeTranscriptParser(() => scope)
    const deepseek = createDeepSeekTranscriptParser(scope)
    claude.row({ type: 'user', uuid: 'external', message: { role: 'user', content: text }, timestamp: now })
    deepseek.row({ type: 'turn/start', data: { turn: 1 }, time: now })
    deepseek.row({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] }, time: now })
    const { messages } = (provider === 'claude' ? claude : deepseek).finish()
    expect(messages[0].content).not.toContain('dummy-input')
    const again = f.build({ history: history(messages) })
    const opened = take(await again.getConversation({ conversationId }))
    expect(opened.messages.at(-1)).toMatchObject({ failure: toChatUiError(key), requestSent: true, hasProgress: false })
    const [item] = (await f.store.read(account)).conversations
    expect(JSON.stringify(item.receipts)).not.toContain('dummy-input')
  })

  it('keeps the dispatch warning without guessing the cause for an unmatched Claude refusal', async () => {
    const now = '2026-12-28T07:38:00.000Z'
    const f = fixture({ defaultScript: { turnId: 'local', deltas: [], emitTurnFailed: balance } }, { now: () => now })
    const conversationId = await f.create('claude')
    take(await f.send(conversationId))
    await f.idle()
    await f.chat.dispose()
    const claude = createClaudeTranscriptParser(() => scope)
    claude.row({ type: 'user', uuid: 'external', message: { role: 'user', content: words }, timestamp: now })
    claude.row({ type: 'assistant', uuid: 'lost', message: { role: 'assistant', content: [] },
      isApiErrorMessage: true, apiError: 'connection_failed', timestamp: now })
    const { messages } = claude.finish()
    const again = f.build({ history: history(messages) })
    const opened = take(await again.getConversation({ conversationId }))
    expect(opened.messages.at(-1)).toMatchObject({ status: 'stopped', requestSent: true, hasProgress: true })
    expect(opened.messages.at(-1)?.failure).toBeUndefined()
    expect(opened.lastStopReason).toBeNull()
  })

  it.each(['network-disconnected', 'user-stopped'] as const)('does not assign %s to a step in a later answered turn', async reason => {
    const error = mapErrorToNativeChatError({ code: 'NETWORK_ERROR' })
    const f = fixture({ defaultScript: { turnId: 'old', deltas: [], emitTurnFailed: error } },
      { now: () => new Date(1_699_999_900_000).toISOString() })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    await f.chat.dispose()
    if (reason === 'user-stopped') await f.store.update(account, index => {
      index.conversations[0].lastStopReason = reason
    })
    expect((await f.store.read(account)).conversations[0].lastStopReason).toBe(reason)
    const page = path.join(__dirname, '../../xingmang/panels/pages/conversation')
    const { buildTurn } = await import(/* @vite-ignore */ pathToFileURL(path.join(page, 'transcript.ts')).href)
    for (const position of ['after', 'before'] as const) {
      const messages = completedWithStep('external', position, 'failed')
      const again = f.build({ history: history(messages) })
      const opened = take(await again.getConversation({ conversationId }))
      expect(opened.messages).toEqual(messages)
      expect(opened.lastStopReason).toBeNull()
      const turn = buildTurn({ turnId: 'external', messages: opened.messages }, { active: false, lastStop: opened })
      expect(turn.stop).toBeUndefined()
      expect(turn.finishedAt).toBeDefined()
      const paged = f.build({ history: history(messages) })
      const newest = take(await paged.getConversation({ conversationId, limit: 1 }))
      expect(newest.lastStopReason).toBeNull()
      expect(newest.messages).toEqual(messages.slice(-1))
    }
  })

  it('does not offer an unguarded retry for an unconfirmed stop after dispatch', async () => {
    const error = mapErrorToNativeChatError({ code: 'PROVIDER_RESPONSE_FAILED' })
    const f = fixture({ defaultScript: { turnId: 'old', deltas: [], emitTurnFailed: error } })
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    await f.chat.dispose()
    const again = f.build({ history: history(codex('old', 'interrupted')) })
    const opened = take(await again.getConversation({ conversationId, limit: 1 }))
    const page = path.join(__dirname, '../../xingmang/panels/pages/conversation')
    const { buildTurn } = await import(/* @vite-ignore */ pathToFileURL(path.join(page, 'transcript.ts')).href)
    const { resumeAction } = await import(/* @vite-ignore */ pathToFileURL(path.join(page, 'stop-notice.ts')).href)
    const turn = buildTurn({ turnId: 'old', messages: opened.messages }, { active: false, lastStop: opened })
    expect(turn.stop.requestSent).toBe(true)
    expect(resumeAction(turn.stop.hasProgress)).toBe('continue')
  })

  it('retains the retry warning when an older index lost the evidence for a wallet notice', async () => {
    const f = fixture({ defaultScript: { turnId: 'old', deltas: [], emitTurnFailed: balance } })
    f.hasForwarded.mockReturnValue(true)
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    await f.chat.dispose()
    await f.store.update(account, index => {
      const item = index.conversations[0]
      delete item.receipts[0].quota
      item.lastStopReason = null
    })
    const again = f.build({ history: history(codex('old', 'failed')) })
    const opened = take(await again.getConversation({ conversationId }))
    expect(opened.messages.at(-1)).toMatchObject({
      failure: { code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry' }, hasProgress: false, requestSent: true,
    })
    expect(opened.lastStopReason).toBeNull()
    const recovered = f.build({ history: history(codex('old', 'failed', 'step')) })
    const worked = take(await recovered.getConversation({ conversationId, limit: 1 }))
    expect(worked.messages.at(-1)).toMatchObject({ hasProgress: true, requestSent: true })
    expect(worked).toMatchObject({ lastStopHasProgress: true, lastStopRequestSent: true, lastStopReason: null })
  })
})
