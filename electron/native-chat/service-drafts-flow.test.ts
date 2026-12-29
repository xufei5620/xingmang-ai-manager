import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatDomainService } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { failure, take } from './service-scope'
import { account, cleanUpServices, fixture } from './service.test-support'

// The real home page state on top of the real chat service and real files.

interface Screen {
  connect(): () => void
  signIn(owner: string | null): void
  setHomeText(text: string): void
  sendFromHome(): Promise<string | undefined>
  open(id: string): void
  setText(id: string, text: string): void
  send(id: string): void
  getState(): {
    readonly homeText: string
    readonly choices: Readonly<Record<string, unknown>>
    readonly providerId: string
    readonly conversations: Readonly<Record<string, { readonly text: string; readonly status: string; readonly outgoing?: unknown } | undefined>>
  }
}

const colleague: UiAccountLease = { siteId: 'xm', userId: 271, sessionRevision: 7 }
const home = 'xm:314'

afterEach(cleanUpServices)

async function openScreen(chat: ChatDomainService): Promise<Screen> {
  // The window's code has its own type check, which knows about JSX. Here only its behaviour matters.
  const file = path.join(__dirname, '../../xingmang/panels/host/chat/chat-session.ts')
  const { createChatSession }: { createChatSession(options: object): Screen } = await import(/* @vite-ignore */ pathToFileURL(file).href)
  let next = 0
  const screen = createChatSession({ chat, createId: () => `request-${next += 1}`, now: () => new Date(), notify: () => undefined })
  screen.connect()
  return screen
}

async function ready(screen: Screen): Promise<void> {
  await vi.waitFor(() => {
    const { choices, providerId } = screen.getState()
    expect(choices[providerId]).toBeDefined()
  }, { timeout: 5000, interval: 10 })
  // One more round for whatever else is read when somebody signs in.
  await new Promise((resolve) => { setTimeout(resolve, 100) })
}

describe('words that were typed and not sent', () => {
  it.each(['CONVERSATION_IN_USE', 'SEND_UNCONFIRMED'] as const)('recovers the full sentence after %s with a full draft folder', async code => {
    const { chat, create, build, store } = fixture()
    const owner = { siteId: account.siteId, userId: account.userId }
    const id = await create()
    const text = '再做一张表'
    const drafts = [{ conversationId: id, text }]
    for (let i = 0; i < 13; i++) drafts.push({ conversationId: 'other-' + i, text: '字'.repeat(200_000) })
    const last = { conversationId: 'last', text: '' }
    drafts.push(last)
    await store.update(account, index => {
      for (const { conversationId } of drafts.slice(1)) index.conversations.push({ ...index.conversations[0], conversationId })
    })
    const bytes = drafts.reduce((sum, draft) => sum + Buffer.byteLength(JSON.stringify({ version: 1, draft })) + 1, 0)
    const left = 8 * 1024 * 1024 - bytes - (code === 'CONVERSATION_IN_USE' ? 18 : 0)
    last.text = '字'.repeat(Math.floor(left / 3)) + 'x'.repeat(left % 3)
    for (const result of await Promise.all(drafts.map(draft => chat.saveDraft({ ...draft, owner })))) {
      expect(take(result)).toEqual({ kept: true })
    }
    const sendMessage = vi.fn<ChatDomainService['sendMessage']>(async () => ({ ok: false, error: failure(code) }))
    const screen = await openScreen({ ...chat, sendMessage })
    screen.signIn(home)
    screen.open(id)
    await vi.waitFor(() => expect(screen.getState().conversations[id]).toMatchObject({ status: 'ready', text }), { timeout: 5000 })
    screen.send(id)
    await vi.waitFor(() => expect(screen.getState().conversations[id]?.outgoing).toMatchObject({ text, status: { code } }))
    await chat.dispose()
    screen.signIn(null)
    const restarted = build()
    const again = await openScreen({ ...restarted, sendMessage })
    again.signIn(home)
    again.open(id)
    const recovered = code === 'CONVERSATION_IN_USE'
      ? { text, outgoing: undefined }
      : { text: '', outgoing: { text, status: { code: 'SEND_UNCONFIRMED' } } }
    await vi.waitFor(() => {
      const view = again.getState().conversations[id]
      expect(view?.status).toBe('ready')
      expect(view?.text || view?.outgoing).toBeTruthy()
    }, { timeout: 5000 })
    expect(again.getState().conversations[id]).toMatchObject(recovered)
    expect(take(await restarted.listDrafts()).drafts).toHaveLength(15)
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('are there again after signing out and after a restart, for the same person only, and gone once sent', async () => {
    const { chat, build, switchTo, idle } = fixture()
    const signedOut = async (screen: Screen) => {
      await chat.quiesce()
      screen.signIn(null)
      expect(screen.getState().homeText).toBe('')
    }
    let screen = await openScreen(chat)
    screen.signIn(home)
    await ready(screen)
    screen.setHomeText('帮我整理')
    screen.setHomeText('帮我整理这个月的订单')
    await signedOut(screen)

    // Somebody else on the same computer.
    await switchTo(colleague)
    screen.signIn('xm:271')
    await ready(screen)
    expect(screen.getState().homeText).toBe('')
    screen.setHomeText('同事写的一句')
    await signedOut(screen)

    await switchTo({ ...account, sessionRevision: 8 })
    screen.signIn(home)
    await ready(screen)
    expect(screen.getState().homeText).toBe('帮我整理这个月的订单')

    // Closed and opened again.
    screen.setHomeText('帮我整理这个月的订单，按金额排序')
    await chat.dispose()
    const restarted = build()
    screen = await openScreen(restarted)
    screen.signIn(home)
    await ready(screen)
    expect(screen.getState().homeText).toBe('帮我整理这个月的订单，按金额排序')

    const id = await screen.sendFromHome()
    expect(id).toBeDefined()
    expect(screen.getState().homeText).toBe('')
    await idle()
    await vi.waitFor(() => expect(restarted.getActiveTurnCount()).toBe(0), { timeout: 5000, interval: 10 })
    screen.setText(id!, '还要一份汇总')
    await restarted.dispose()

    const third = build()
    screen = await openScreen(third)
    screen.signIn(home)
    await ready(screen)
    expect(screen.getState().homeText).toBe('')
    screen.open(id!)
    await vi.waitFor(() => expect(screen.getState().conversations[id!]?.status).toBe('ready'), { timeout: 5000, interval: 10 })
    expect(screen.getState().conversations[id!]).toMatchObject({ text: '还要一份汇总', outgoing: undefined })
  })

  it('never land under the next person, however late they arrive', async () => {
    const { chat, switchTo } = fixture()
    const screen = await openScreen(chat)
    screen.signIn(home)
    await ready(screen)
    screen.setHomeText('只给自己看的一句')
    await switchTo(colleague)
    // The window has not heard of the switch yet and one more key arrives.
    screen.setHomeText('只给自己看的一句，还在写')
    await ready(screen)
    screen.signIn('xm:271')
    await ready(screen)
    expect(screen.getState().homeText).toBe('')
    await switchTo(account)
    screen.signIn(home)
    await ready(screen)
    expect(screen.getState().homeText).toBe('只给自己看的一句')
  })
})
