import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotsService } from '../bots/bots-service'
import { createBotsKit, until, unwrap } from '../bots/bots.test-support'
import { UnattendedModelError, type UnattendedModelRequest } from '../unattended-model/client'
import { createMessageCenter, type MessageCenter } from './center'
import { buildBotMessages, unwrapMessages } from './source-messages'

let kit: ReturnType<typeof createBotsKit>
let service: BotsService
let center: MessageCenter
let sequence = 0

const requestId = () => `request-${sequence += 1}`
const read = (companionId: string) => () => service.getCompanion({ companionId })
const noBalance = () => Promise.reject(new UnattendedModelError('rejected', 'insufficient-balance', '余额不足'))
async function planned(request: UnattendedModelRequest): Promise<string> {
  await request.onHandedOver({ group: 'g', model: 'm' })
  return JSON.stringify({ folders: [{ name: '合同', files: [1] }] })
}

beforeEach(async () => {
  kit = createBotsKit()
  kit.write('a.pdf')
  kit.signIn('7')
  service = kit.createService()
  await service.start()
  const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
  center = createMessageCenter({
    store: { read: async () => ({ read: [], firstSeen: {} }), write: async () => undefined },
    captureAccount: () => ({ lease, isCurrent: () => true }),
    sources: () => new Map([['bots', {
      read: async () => buildBotMessages(unwrapMessages(await service.getOverview())),
      subscribe: (listener) => service.subscribe((event) => { if (event.type === 'overview-changed') listener(buildBotMessages(event.overview)) }),
    }]]),
    onError: vi.fn(),
  })
  await center.service.getSnapshot()
})
afterEach(async () => {
  center.dispose()
  await service.dispose()
  kit.cleanup()
})

async function messages() {
  const { items, unreadCount } = unwrapMessages(await center.service.getSnapshot())
  expect(new Set(items.map(({ id }) => id)).size).toBe(items.length)
  return { unreadCount, details: items.map(({ detail }) => detail) }
}

async function stoppedWithoutBalance(): Promise<string> {
  kit.answer = noBalance
  const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
  unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
  unwrap(await service.runNow({ companionId, clientRequestId: requestId() }))
  await until(read(companionId), ({ state }) => state === 'stopped')
  expect((await messages()).unreadCount).toBe(1)
  await center.service.markAllRead()
  expect((await messages()).unreadCount).toBe(0)
  await kit.clock.advance(1_000)
  return companionId
}

describe('messages of a bot that goes on after it stopped', () => {
  it('rings again when it stops for the same reason, and never brings the earlier stop back', async () => {
    const companionId = await stoppedWithoutBalance()
    let refuse: () => void = () => undefined
    kit.answer = () => new Promise((_resolve, reject) => { refuse = () => reject(new UnattendedModelError('rejected', 'insufficient-balance', '余额不足')) })
    unwrap(await service.continueRun({ companionId, clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'running')
    expect(await messages()).toEqual({ unreadCount: 0, details: [] })
    await vi.waitFor(() => expect(kit.requests).toHaveLength(2))
    refuse()
    await until(read(companionId), ({ state }) => state === 'stopped')
    expect((await messages())).toMatchObject({ unreadCount: 1, details: [expect.stringContaining('余额不足')] })
    await center.service.markAllRead()
    await kit.clock.advance(1_000)
    kit.answer = planned
    unwrap(await service.continueRun({ companionId, clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
    expect(await messages()).toEqual({ unreadCount: 1, details: ['将 1 个文件整理到 1 个文件夹'] })
  })

  it('does not ring again after a pause or an undone removal, and can still go on from there', async () => {
    const companionId = await stoppedWithoutBalance()
    async function pause() {
      unwrap(await service.pause({ companionId }))
      return () => service.resume({ companionId })
    }
    async function remove() {
      const { undoToken } = unwrap(await service.remove({ companionId }))
      return () => service.undoRemove({ undoToken })
    }
    for (const leave of [pause, remove]) {
      const comeBack = await leave()
      expect((await messages()).unreadCount).toBe(0)
      unwrap(await comeBack())
      expect(unwrap(await read(companionId)())).toMatchObject({ state: 'stopped', stopReason: 'insufficient-balance' })
      expect(await messages()).toMatchObject({ unreadCount: 0, details: [expect.stringContaining('余额不足')] })
    }
    kit.answer = planned
    unwrap(await service.continueRun({ companionId, clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
  })

  it('keeps an earlier stop as read after the customer starts over instead', async () => {
    const companionId = await stoppedWithoutBalance()
    kit.answer = planned
    unwrap(await service.runNow({ companionId, clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
    expect(await messages()).toEqual({ unreadCount: 1, details: ['将 1 个文件整理到 1 个文件夹', '余额不足'] })
  })
})
