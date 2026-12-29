import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatDomainService } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { account, cleanUpServices, fixture } from './service.test-support'
import { take } from './service-scope'

// The real home page state on top of the real chat service and real files.

interface Screen {
  connect(): () => void
  signIn(owner: string | null, keepHomeDraft?: boolean): void
  setHomeText(text: string): void
  sendFromHome(): Promise<string | undefined>
  open(id: string): void
  setText(id: string, text: string): void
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
  it('recovers both parts of an oversized home merge without shortening it before a restart', async () => {
    const { chat, build } = fixture()
    const saved = '原'.repeat(199_998)
    const owner = { siteId: account.siteId, userId: account.userId }
    expect(await chat.saveDraft({ owner, conversationId: null, text: saved })).toMatchObject({ ok: true, data: { kept: true } })
    const screen = await openScreen(chat)
    screen.setHomeText('新字')
    screen.signIn(home, true)
    await ready(screen)
    const merged = saved + '\n新字'
    expect(screen.getState().homeText === merged).toBe(true)
    await chat.dispose()

    const restarted = build()
    const stored = take(await restarted.listDrafts()).drafts
    expect(stored).toHaveLength(1)
    expect(stored[0].text === saved).toBe(true)
    expect(stored[0].homeOverflow).toBe('新字')
    const reopened = await openScreen(restarted)
    reopened.signIn(home)
    await ready(reopened)
    expect(reopened.getState().homeText).toHaveLength(200_001)
    expect(reopened.getState().homeText === merged).toBe(true)
    reopened.setHomeText(merged.slice(1))
    await restarted.dispose()

    const third = build()
    expect(take(await third.listDrafts()).drafts[0].homeOverflow).toBeUndefined()
    const shortened = await openScreen(third)
    shortened.signIn(home)
    await ready(shortened)
    expect(shortened.getState().homeText === merged.slice(1)).toBe(true)
    shortened.setHomeText('')
    await third.dispose()
    const last = build()
    expect(take(await last.listDrafts()).drafts).toEqual([])
    const cleared = await openScreen(last)
    cleared.signIn(home)
    await ready(cleared)
    expect(cleared.getState().homeText).toBe('')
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
