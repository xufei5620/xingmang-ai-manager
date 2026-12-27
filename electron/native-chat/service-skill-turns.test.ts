import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatDomainService } from '../ui-bridge/core/chat-contract'
import { readCodexTurn } from './history/codex'
import { buildHistoryPathScope } from './history/transcript'
import type { NativeChatHistory } from './service-rooms'
import { take } from './service-scope'
import { account, cleanUpServices, fixture } from './service.test-support'

afterEach(cleanUpServices)

const words = '整理这一周'
const answer = { deltas: ['好的'], completionText: '好的' }
const ownFirstLines = [
  '$PATH\n\n是什么',
  '$env:PATH\n\n怎么改',
  '$变量\n\n怎么读',
  '$AAPL $TSLA\n\n帮我看看这两只',
]

/** Reads back what Codex keeps, with the reader the app uses: the words it was given, whoever wrote them. */
function kept(...turns: readonly (readonly [turnId: string, said: string])[]): NativeChatHistory {
  const scope = buildHistoryPathScope(['/project'], '/home')
  const messages = turns.flatMap(([id, text], position) => readCodexTurn({
    id, status: 'completed', error: null, startedAt: 1_700_000_000 + position * 60,
    items: [{ type: 'userMessage', id: id + '-user', content: [{ type: 'text', text }] }, { type: 'agentMessage', id: id + '-answer', text: '好的' }],
  }, scope).messages)
  return async () => ({ ok: true, data: { messages, hasEarlier: false, nextBeforeMessageId: null, incomplete: false, title: null, modelId: null, updatedAt: null } })
}

/** One message was sent, Codex calls its turn `native-1`, and the app was closed. */
async function sentOnce(skillIds?: readonly string[], text = words) {
  const f = fixture({ defaultScript: { ...answer, turnId: 'native-1' } })
  const id = await f.create()
  take(await f.chat.sendMessage({ ...f.input(id), text, ...(skillIds ? { skillIds } : {}) }))
  await f.idle()
  await f.chat.dispose()
  async function said(chat: ChatDomainService) {
    const { messages } = take(await chat.getConversation({ conversationId: id }))
    return messages.filter(({ role }) => role === 'user').map(({ content, skillIds: used }) => used ? { content, skillIds: used } : { content })
  }
  return { ...f, id, said }
}

interface Screen {
  connect(): () => void
  signIn(owner: string): void
  open(id: string): void
  retry(id: string, turnId: string): void
  getState(): { readonly conversations: Readonly<Record<string, { readonly status: string } | undefined>> }
}

/** The button under a turn that did nothing, on the page the customer sees. */
async function retry(chat: ChatDomainService, id: string, turnId: string): Promise<void> {
  // The window's code has its own type check, which knows about JSX. Here only its behaviour matters.
  const file = path.join(__dirname, '../../xingmang/panels/host/chat/chat-session.ts')
  const { createChatSession }: { createChatSession(options: object): Screen } = await import(/* @vite-ignore */ pathToFileURL(file).href)
  const screen = createChatSession({ chat, createId: randomUUID, now: () => new Date(), notify: () => undefined })
  screen.connect()
  screen.signIn('xm:314')
  screen.open(id)
  await vi.waitFor(() => expect(screen.getState().conversations[id]?.status).toBe('ready'), { timeout: 5000, interval: 10 })
  screen.retry(id, turnId)
}

describe('messages read back from Codex', () => {
  it('keeps a first line that starts with a dollar sign: shown again, exported and sent again', async () => {
    const f = await sentOnce(undefined, ownFirstLines[0])
    const saveExport = vi.fn(async (_name: string, _text: string) => true)
    const turns = ownFirstLines.map((text, position) => ['native-' + (position + 1), text] as const)
    const chat = f.build({ history: kept(...turns), saveExport })
    expect(await f.said(chat)).toEqual(ownFirstLines.map((content) => ({ content })))
    expect(take(await chat.exportConversation({ conversationId: f.id }))).toEqual({ canceled: false })
    for (const text of ownFirstLines) expect(saveExport.mock.calls[0]?.[1]).toContain(text)
    for (const [turnId, text] of turns) {
      const again = f.build({ history: kept([turnId, text]) })
      const before = f.operations.length
      await retry(again, f.id, turnId)
      await vi.waitFor(() => expect(f.operations.length).toBe(before + 1), { timeout: 5000, interval: 10 })
      await vi.waitFor(() => expect(again.getActiveTurnCount()).toBe(0), { timeout: 5000, interval: 10 })
      const [sent] = f.operations.at(-1)!.getCalls().sendMessage
      expect(sent).toMatchObject({ text })
      expect(sent).not.toHaveProperty('skillIds')
      await again.dispose()
    }
  })

  it('shows the skills a message was really sent with, also the ones whose name Codex never writes down, and uses them again', async () => {
    const skillIds = ['周报整理', 'PDF 处理', '3d-model']
    const f = await sentOnce(skillIds)
    const chat = f.build({ history: kept(['native-1', `$周报整理\n\n${words}`]) })
    expect(await f.said(chat)).toEqual([{ content: words, skillIds }])
    await retry(chat, f.id, 'native-1')
    await vi.waitFor(() => expect(f.operations).toHaveLength(2), { timeout: 5000, interval: 10 })
    await vi.waitFor(() => expect(chat.getActiveTurnCount()).toBe(0), { timeout: 5000, interval: 10 })
    expect(f.operations[1].getCalls().sendMessage).toMatchObject([{ text: words, skillIds }])
  })

  it('takes off only the line it wrote itself, even when the customer wrote the same one below', async () => {
    const own = `$周报整理\n\n${words}`
    const f = await sentOnce(['周报整理'], own)
    expect(await f.said(f.build({ history: kept(['native-1', `$周报整理\n\n${own}`]) }))).toEqual([{ content: own, skillIds: ['周报整理'] }])
    // Whatever Codex has is not what was handed to it: every word of it stays.
    expect(await f.said(f.build({ history: kept(['native-1', `$别的\n\n${words}`]) }))).toEqual([{ content: `$别的\n\n${words}`, skillIds: ['周报整理'] }])
  })

  it('leaves the words as they are when nothing was recorded for that turn', async () => {
    const f = await sentOnce(['周报整理'])
    const text = `$周报整理\n\n${words}`
    // Sent in Codex itself, or on another computer.
    expect(await f.said(f.build({ history: kept(['native-1', text], ['elsewhere', text]) })))
      .toEqual([{ content: words, skillIds: ['周报整理'] }, { content: text }])
    await f.store.update(account, (draft) => { draft.conversations[0].skillTurns = [] })
    expect(await f.said(f.build({ history: kept(['native-1', text]) }))).toEqual([{ content: text }])
  })

  it('records the turn and the names, nothing that was said, and drops them with the conversation', async () => {
    const f = await sentOnce(['周报整理', 'PDF 处理'])
    const [saved] = (await f.store.read(account)).conversations
    expect(saved.skillTurns).toEqual([{ turnId: 'native-1', skillIds: ['周报整理', 'PDF 处理'] }])
    expect((await f.store.read({ ...account, siteId: 'api' })).conversations).toEqual([])
    const chat = f.build()
    take(await chat.removeConversation({ conversationId: f.id }))
    expect(JSON.stringify(await f.store.read(account))).not.toContain('周报整理')
    const plain = await sentOnce()
    expect((await plain.store.read(account)).conversations[0].skillTurns).toEqual([])
  })
})
