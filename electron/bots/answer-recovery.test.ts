import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBotStore } from './bot-store'
import type { BotsService } from './bots-service'
import { createBotsKit, until, unwrap } from './bots.test-support'
import type { CompanionDomainEvent } from './contract'

describe('saving a paid bot answer', () => {
  let kit: ReturnType<typeof createBotsKit>
  let service: BotsService
  let companionId: string
  let full: boolean
  let failAt: 'answer' | 'result'
  let events: CompanionDomainEvent[]

  beforeEach(async () => {
    kit = createBotsKit()
    kit.signIn('7')
    kit.write('a.pdf')
    full = false
    failAt = 'answer'
    events = []
    const store = createBotStore({ userDataPath: kit.userData, storage: kit.storage })
    service = kit.createService({
      store: {
        ...store,
        async save(owner, bot, current) {
          if (failAt === 'result' && bot.tidy?.phase === 'awaiting-confirmation') full = true
          if (full) throw Object.assign(new Error('write failed'), { code: 'ENOSPC' })
          await kit.clock.track(store.save(owner, bot, current))
        },
      },
    })
    service.subscribe((event) => events.push(event))
    await service.start()
    companionId = unwrap(await service.addPreset({ kind: 'tidy' })).companionId
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: 'folder' }))
    kit.answer = async (request) => {
      await request.onHandedOver({ group: 'g', model: 'm' })
      full = failAt === 'answer'
      return '{"folders":[{"name":"合同","files":[1]}]}'
    }
  })

  afterEach(async () => {
    await service.dispose()
    kit.cleanup()
  })

  const read = () => service.getCompanion({ companionId })

  async function loseWrite() {
    unwrap(await service.runNow({ companionId, clientRequestId: 'first' }))
    const pending = await until(read, ({ state }) => state !== 'running')
    expect(pending).toMatchObject({ state: 'save-pending', needsCustomer: true, nextRunAt: null, result: null })
    expect(pending.attentionText).toContain('空间不够')
    expect(pending.attentionText).toContain('重新保存')
    expect(pending.waiting?.id).toBeTruthy()
    return { companionId, saveAnswerId: pending.waiting!.id }
  }

  it('keeps the answer through repeated write failures and never pays again on retry or a timer', async () => {
    unwrap(await service.updateSettings({ companionId, scheduleEnabled: true, schedule: { frequency: 'daily', time: '12:00' } }))
    const retry = await loseWrite()
    expect(events).toContainEqual(expect.objectContaining({ type: 'companion-changed', detail: expect.objectContaining({ state: 'save-pending' }) }))
    expect(unwrap(await service.getOverview())).toMatchObject({ needsCustomerCount: 1, companions: [{ state: 'save-pending' }] })
    expect(JSON.stringify([events, kit.logs])).not.toContain('合同')
    expect((await service.continueRun(retry)).ok).toBe(false)
    expect(unwrap(await read()).waiting?.id).toBe(retry.saveAnswerId)
    full = false
    await kit.clock.advance(2 * 86_400_000)
    expect((await service.runNow({ companionId, clientRequestId: 'again' })).ok).toBe(false)
    expect((await service.continueRun({ companionId, clientRequestId: 'resume' })).ok).toBe(false)
    expect((await service.chooseTidyFolder({ companionId, place: 'desktop', clientRequestId: 'other' })).ok).toBe(false)
    expect((await service.remove({ companionId })).ok).toBe(false)
    expect(unwrap(await read()).waiting?.id).toBe(retry.saveAnswerId)
    unwrap(await service.continueRun(retry))
    const saved = await until(read, ({ state }) => state === 'awaiting-confirmation')
    expect(service.activeWork().unsaved).toBe(0)
    expect(saved.result).toMatchObject({ folders: [{ name: '合同' }] })
    expect(saved.nextRunAt).not.toBeNull()
    expect((await service.continueRun(retry)).ok).toBe(false)
    await service.dispose()
    service = kit.createService()
    await service.start()
    expect(unwrap(await read()).result).toEqual(saved.result)
    expect(kit.requests).toHaveLength(1)
  })

  it('can commit an already prepared result when the final write runs out of space', async () => {
    failAt = 'result'
    const retry = await loseWrite()
    failAt = 'answer'
    full = false
    unwrap(await service.continueRun(retry))
    expect(unwrap(await read()).state).toBe('awaiting-confirmation')
    expect(kit.requests).toHaveLength(1)
  })

  it('keeps the result under a fresh save ID if the disk fills again after saving the answer', async () => {
    const retry = await loseWrite()
    full = false
    failAt = 'result'
    unwrap(await service.continueRun(retry))
    const pending = await until(read, ({ state }) => state === 'save-pending')
    expect(pending.waiting?.id).not.toBe(retry.saveAnswerId)
    full = false
    failAt = 'answer'
    expect((await service.continueRun(retry)).ok).toBe(false)
    const next = { companionId, saveAnswerId: pending.waiting!.id }
    const results = await Promise.all([service.continueRun(next), service.continueRun(next)])
    expect(results.filter(({ ok }) => ok)).toHaveLength(1)
    expect(unwrap(await read()).state).toBe('awaiting-confirmation')
    expect(kit.requests).toHaveLength(1)
  })

  it('keeps the local save available when quitting for an update is called off', async () => {
    const retry = await loseWrite()
    await Promise.all([service.suspend(), service.suspend()])
    await service.reopen()
    expect(unwrap(await read())).toMatchObject({ state: 'save-pending', waiting: { id: retry.saveAnswerId } })
    full = false
    unwrap(await service.continueRun(retry))
    await until(read, ({ state }) => state === 'awaiting-confirmation')
    expect(kit.requests).toHaveLength(1)
  })

  it('reports unsaved work until the answer has been saved and does not revive it after sign-out', async () => {
    const retry = await loseWrite()
    expect(service.activeWork()).toMatchObject({ asking: 0, moving: 0, unsaved: 1 })
    await service.suspend()
    kit.signOut()
    kit.signIn('7')
    full = false
    await service.reopen()
    expect(service.activeWork()).toMatchObject({ unsaved: 0 })
    expect(unwrap(await read()).stopReason).toBe('result-unknown')
    expect((await service.continueRun(retry)).ok).toBe(false)
    expect(kit.requests).toHaveLength(1)
  })

  it('does not apply an old save click to a different account or a new login', async () => {
    const retry = await loseWrite()
    full = false
    kit.signIn('8')
    expect(unwrap(await service.getOverview()).companions).toEqual([])
    expect((await service.continueRun(retry)).ok).toBe(false)
    kit.signIn('7')
    expect(unwrap(await read()).stopReason).toBe('result-unknown')
    expect((await service.continueRun(retry)).ok).toBe(false)
    expect(kit.requests).toHaveLength(1)
  })
})
