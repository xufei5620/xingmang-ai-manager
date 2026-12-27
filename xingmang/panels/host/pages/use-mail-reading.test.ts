import { describe, expect, it } from 'vitest'
import type { MailAppState, MailEvent } from '../../../core/mail-contract'
import { mailState } from '../../fixtures/mail'
import type { MailReading } from '../../pages/bots/mail-bot'
import { watchMail } from './use-mail-reading'

type Service = Parameters<typeof watchMail>[0]
type Reply = Awaited<ReturnType<Service['getState']>>

const known: Reply = { ok: true, data: mailState }

function failWith(code: 'UNAUTHENTICATED' | 'SERVER_ERROR'): Reply {
  return { ok: false, error: { code, customerMessage: '未能读取', retryable: false } }
}

function createFixture(...replies: readonly (() => Promise<Reply>)[]) {
  let listener: ((event: MailEvent) => void) | null = null
  let reads = 0
  const heard: MailReading[] = []
  const stop = watchMail({
    getState: () => replies[reads++]!(),
    subscribe(next) {
      listener = next
      return () => { listener = null }
    },
  }, (reading) => { heard.push(reading) })
  return {
    heard, stop,
    get reads() { return reads },
    get isListening() { return listener !== null },
    tell(state: MailAppState) { listener?.({ type: 'state', sessionRevision: 1, state }) },
    async settle() { for (let round = 0; round < 5; round += 1) await Promise.resolve() },
  }
}

describe('reading mail for the bots page', () => {
  it('reads once, follows changes and stops', async () => {
    const fixture = createFixture(async () => known)
    await fixture.settle()
    fixture.tell({ ...mailState, mailboxes: [] })
    expect(fixture.heard).toEqual([{ kind: 'known', state: mailState }, { kind: 'known', state: { ...mailState, mailboxes: [] } }])
    fixture.stop()
    expect(fixture.isListening).toBe(false)
  })

  it('lets a slow read cover nothing newer, and says nothing after it stopped', async () => {
    let answer: (reply: Reply) => void = () => undefined
    const slow = () => new Promise<Reply>((resolve) => { answer = resolve })
    const fixture = createFixture(slow)
    fixture.tell({ ...mailState, enabled: false })
    answer(known)
    await fixture.settle()
    expect(fixture.heard).toEqual([{ kind: 'known', state: { ...mailState, enabled: false } }])
    const stopped = createFixture(slow)
    stopped.stop()
    answer(known)
    await stopped.settle()
    expect(stopped.heard).toEqual([])
  })

  it('reports a failed read as failed', async () => {
    for (const reply of [async () => failWith('SERVER_ERROR'), () => Promise.reject(new Error('C:\\Users'))]) {
      const fixture = createFixture(reply)
      await fixture.settle()
      expect(fixture.heard).toEqual([{ kind: 'failed' }])
    }
  })

  it('waits for the account and then asks again, because only a read knows whether mail is switched off', async () => {
    const fixture = createFixture(async () => failWith('UNAUTHENTICATED'), async () => ({ ok: true, data: { ...mailState, switchedOff: true } }))
    await fixture.settle()
    expect(fixture.heard).toEqual([])
    fixture.tell(mailState)
    await fixture.settle()
    expect(fixture.reads).toBe(2)
    expect(fixture.heard).toEqual([{ kind: 'known', state: { ...mailState, switchedOff: true } }])
  })
})
