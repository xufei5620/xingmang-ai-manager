import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBotStore, type BotStore } from './bot-store'
import type { BotsService } from './bots-service'
import { createBotsKit, unwrap } from './bots.test-support'

const owner = { realmId: 'xm-account', userId: '7' } as const
const expired = { ok: false, error: { code: 'REQUEST_NOT_FOUND' } }
let kit: ReturnType<typeof createBotsKit>
let store: BotStore
let service: BotsService
let companionId: string
let timers: (() => void)[]

beforeEach(async () => {
  kit = createBotsKit()
  kit.signIn(owner.userId)
  store = createBotStore({ userDataPath: kit.userData, storage: kit.storage })
  const remove = store.remove
  store.remove = vi.fn<BotStore['remove']>((account, id) => kit.clock.track(remove(account, id)))
  timers = []
  service = kit.createService({
    store,
    timers: { setTimer(callback, delayMs) {
      timers.push(callback)
      return kit.clock.setTimer(callback, delayMs)
    } },
  })
  await service.start()
  companionId = unwrap(await service.addPreset({ kind: 'news' })).companionId
  unwrap(await service.updateNewsSettings({ companionId, topics: ['新闻'], addSite: 'example.com' }))
})

afterEach(async () => {
  await service.dispose()
  kit.cleanup()
})

describe('bot removal', () => {
  it('gives a second removal a full minute even if the canceled timer still fires', async () => {
    const first = unwrap(await service.remove({ companionId }))
    const stale = timers.at(-1)!
    await kit.clock.advance(55_000)
    unwrap(await service.undoRemove(first))
    const second = unwrap(await service.remove({ companionId }))
    await kit.clock.advance(5_000)
    stale()
    await kit.clock.advance(54_999)
    expect(await service.undoRemove(first)).toMatchObject(expired)
    expect(unwrap(await service.undoRemove(second)).companionId).toBe(companionId)
    expect(kit.clock.timerCount()).toBe(0)
    expect(store.remove).not.toHaveBeenCalled()
  })

  it('only accepts the original owner even with matching bot ids and removal times', async () => {
    const other = { ...owner, userId: '8' }
    const [bot] = (await store.load(owner)).bots
    await store.save(other, bot, () => true)
    const first = unwrap(await service.remove({ companionId }))
    kit.signIn(other.userId)
    const second = unwrap(await service.remove({ companionId }))
    expect(await service.undoRemove(first)).toMatchObject(expired)
    kit.signOut()
    await kit.clock.advance(59_999)
    kit.signIn(owner.userId)
    expect(await service.undoRemove(second)).toMatchObject(expired)
    expect(unwrap(await service.getOverview()).companions).toEqual([])
    expect(unwrap(await service.undoRemove(first)).companionId).toBe(companionId)
    kit.signIn(other.userId)
    unwrap(await service.getOverview())
    await kit.clock.advance(1)
    expect(await service.undoRemove(second)).toMatchObject(expired)
    expect((await store.load(other)).bots).toEqual([])
    expect((await store.load(owner)).bots).toMatchObject([{ botId: companionId, removedAt: null }])
  })

  it('rejects an expired undo even before a delayed timer runs', async () => {
    const token = unwrap(await service.remove({ companionId }))
    kit.clock.jump(new Date(kit.clock.now().getTime() + 60_000).toISOString())
    expect(await service.undoRemove(token)).toMatchObject(expired)
    kit.signOut()
    kit.signIn(owner.userId)
    unwrap(await service.getOverview())
    expect((await store.load(owner)).bots).toEqual([])
  })

  it('commits only one of two simultaneous undo requests', async () => {
    const token = unwrap(await service.remove({ companionId }))
    const results = await Promise.all([service.undoRemove(token), service.undoRemove(token)])
    expect(results).toMatchObject([{ ok: true }, expired])
  })

  it('waits for an undo already writing to disk when its minute expires', async () => {
    const token = unwrap(await service.remove({ companionId }))
    await kit.clock.advance(59_999)
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const writing = new Promise<void>((resolve) => { started = resolve })
    const save = store.save
    vi.spyOn(store, 'save').mockImplementationOnce(async (...args) => {
      started()
      await held
      await save(...args)
    })
    const undo = service.undoRemove(token)
    await writing
    await kit.clock.advance(1)
    release()
    expect(unwrap(await undo).companionId).toBe(companionId)
    await service.suspend()
    expect(store.remove).not.toHaveBeenCalled()
    expect((await store.load(owner)).bots).toMatchObject([{ botId: companionId, removedAt: null }])
  })
})
