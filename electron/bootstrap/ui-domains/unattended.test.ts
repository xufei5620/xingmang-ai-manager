import { describe, expect, it, vi } from 'vitest'
import { createRemoteFeatureGate } from '../../remote-feature-gate'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { UiAccountTicket, UiDomainEnvironment } from './types'
import { resolveUnattendedParts } from './unattended'

function setUp() {
  let lease: UiAccountLease | null = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  let person = 0
  let switching = false
  let answer: (text: string) => void = () => undefined
  const completeOnce = vi.fn(async (input: { beforeSend?: () => Promise<void>; billing?: { onRelayDispatch(sent: boolean): void } }) => {
    await input.beforeSend?.()
    input.billing?.onRelayDispatch(true)
    return new Promise<string>((resolve) => { answer = resolve })
  })
  const listGroups = vi.fn(async () => [{ name: 'default' }])
  const prepareGroup = vi.fn(async () => ({ models: ['deepseek-v3', 'gpt-5.1', 'claude-sonnet-4-5'] }))
  const remoteFeatures = createRemoteFeatureGate()
  const environment = {
    currentBusiness: () => ({
      chatService: { completeOnce },
      chatCredentials: { listGroups, prepareGroup },
    }),
    hostOptions: {},
    remoteFeatures,
    readAccountLease: () => lease,
    captureAccount(): UiAccountTicket | null {
      if (!lease || switching) return null
      const captured = person
      return { lease, isCurrent: () => !switching && captured === person }
    },
  } as unknown as UiDomainEnvironment
  return {
    environment, completeOnce, listGroups, prepareGroup, remoteFeatures,
    answer: (text: string) => answer(text),
    signIn(userId: number, sessionRevision: number, siteId: UiAccountLease['siteId'] = 'xm') {
      if (lease?.userId !== userId || lease.siteId !== siteId) person += 1
      lease = { siteId, userId, sessionRevision }
    },
    switching(value: boolean) { switching = value },
  }
}

async function ask(fixture: ReturnType<typeof setUp>) {
  const { model } = resolveUnattendedParts(fixture.environment)
  const family = (await model.listOptions()).find(({ available }) => available)!.family
  const reply = model.complete({ family, messages: [{ role: 'user', content: '你好' }], signal: new AbortController().signal, onHandedOver: async () => undefined })
  // 用例自己会等它，这里只是不让它先报“没人接”。
  reply.catch(() => undefined)
  await vi.waitFor(() => expect(fixture.completeOnce).toHaveBeenCalledOnce())
  await new Promise((resolve) => setImmediate(resolve))
  return reply
}

describe('resolveUnattendedParts', () => {
  it('gives every domain the same counter and the same way to the model', () => {
    const { environment } = setUp()
    expect(resolveUnattendedParts(environment)).toBe(resolveUnattendedParts(environment))
    expect(resolveUnattendedParts(setUp().environment)).not.toBe(resolveUnattendedParts(environment))
  })

  it('stops listing DeepSeek as soon as it is switched off, and lists it again afterwards', async () => {
    const { environment, remoteFeatures } = setUp()
    const { model } = resolveUnattendedParts(environment)
    const usable = async () => (await model.listOptions()).filter(({ available }) => available).map(({ family }) => family)
    expect(await usable()).toEqual(['deepseek', 'gpt', 'claude'])
    remoteFeatures.update(['deepseek-models'])
    expect(await usable()).toEqual(['gpt', 'claude'])
    remoteFeatures.update([])
    expect(await usable()).toEqual(['deepseek', 'gpt', 'claude'])
  })

  it('keeps an answer when the same person signs in again meanwhile', async () => {
    const fixture = setUp()
    const reply = ask(fixture)
    await vi.waitFor(() => expect(fixture.completeOnce).toHaveBeenCalledOnce())
    await new Promise((resolve) => setImmediate(resolve))
    fixture.switching(true)
    fixture.signIn(7, 2)
    fixture.switching(false)
    fixture.answer('好')
    expect(await reply).toBe('好')
  })

  it.each(['different user', 'same number on another site', 'round trip', 'transition'])('stops before preparing a group after a delayed list (%s)', async (change) => {
    const fixture = setUp()
    const { model } = resolveUnattendedParts(fixture.environment)
    const pending = model.listOptions().catch((error: unknown) => error)
    expect(fixture.listGroups).toHaveBeenCalledOnce()
    if (change === 'transition') fixture.switching(true)
    else if (change === 'different user') fixture.signIn(8, 2)
    else {
      fixture.signIn(7, 2, 'api')
      if (change === 'round trip') fixture.signIn(7, 3)
    }
    const outcome = await pending
    expect(fixture.prepareGroup).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ kind: 'not-sent', reason: 'canceled' })
    fixture.switching(false)
    expect((await model.listOptions()).some(({ available }) => available)).toBe(true)
    expect(fixture.prepareGroup).toHaveBeenCalledOnce()
    expect(fixture.completeOnce).not.toHaveBeenCalled()
  })

  it('never begins a catalog lookup without an active account ticket', async () => {
    const fixture = setUp()
    fixture.switching(true)
    const { model } = resolveUnattendedParts(fixture.environment)
    await expect(model.listOptions()).rejects.toMatchObject({ kind: 'not-sent' })
    expect(fixture.listGroups).not.toHaveBeenCalled()
    expect(fixture.prepareGroup).not.toHaveBeenCalled()
  })

  it('allows a catalog lookup to finish after the same person signs in again', async () => {
    const fixture = setUp()
    const { model } = resolveUnattendedParts(fixture.environment)
    const pending = model.listOptions()
    fixture.signIn(7, 2)
    expect((await pending).some(({ available }) => available)).toBe(true)
    expect(fixture.prepareGroup).toHaveBeenCalledOnce()
  })

  it('sends nothing while an account change is still going on', async () => {
    const fixture = setUp()
    const { model } = resolveUnattendedParts(fixture.environment)
    const family = (await model.listOptions()).find(({ available }) => available)!.family
    const reply = model.complete({
      family, messages: [{ role: 'user', content: '你好' }], signal: new AbortController().signal,
      onHandedOver: async () => { fixture.switching(true) },
    })
    await expect(reply).rejects.toMatchObject({ kind: 'not-sent' })
  })

  it('drops an answer after someone else signed in, even when the first person is back', async () => {
    const fixture = setUp()
    const reply = ask(fixture)
    reply.catch(() => undefined)
    await vi.waitFor(() => expect(fixture.completeOnce).toHaveBeenCalledOnce())
    await new Promise((resolve) => setImmediate(resolve))
    fixture.signIn(8, 2)
    fixture.signIn(7, 3)
    fixture.answer('好')
    await expect(reply).rejects.toThrow()
  })
})
