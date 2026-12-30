import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { archiveTidy, type StoredBot } from './bot-schema'
import { createBotStore } from './bot-store'
import type { BotsService } from './bots-service'
import { createBotsKit, settle, until, unwrap } from './bots.test-support'
import type { CompanionDetail, CompanionTidyPlan } from './contract'

const day = 86_400_000
let kit: ReturnType<typeof createBotsKit>
let service: BotsService
let sequence = 0

beforeEach(async () => {
  kit = createBotsKit()
  kit.signIn('7')
  service = kit.createService()
  await service.start()
})
afterEach(async () => {
  await service.dispose()
  kit.cleanup()
})

const requestId = () => `request-${sequence += 1}`
const read = (companionId: string) => () => service.getCompanion({ companionId })
const planOf = (detail: CompanionDetail) => detail.result as CompanionTidyPlan
const home = () => fs.readdirSync(kit.downloads).sort()

function sortInto(name: string): void {
  kit.answer = async (request) => {
    await request.onHandedOver({ group: 'g', model: 'm' })
    return JSON.stringify({ folders: [{ name, files: [1] }] })
  }
}

async function planned(): Promise<CompanionDetail> {
  const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
  unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
  unwrap(await service.updateSettings({ companionId, scheduleEnabled: true }))
  unwrap(await service.runNow({ companionId, clientRequestId: requestId() }))
  return until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
}

async function confirm(detail: CompanionDetail): Promise<CompanionDetail> {
  const { planId, revision } = planOf(detail)
  unwrap(await service.confirmTidyPlan({ companionId: detail.companionId, planId, revision }))
  return until(read(detail.companionId), ({ state }) => state !== 'running')
}

async function restart(): Promise<void> {
  await service.dispose()
  service = kit.createService()
  await service.start()
}

describe('tidy records on a full disk', () => {
  async function failWritesWhen(full: (bot: StoredBot) => boolean): Promise<void> {
    await service.dispose()
    const store = createBotStore({ userDataPath: kit.userData, storage: kit.storage })
    service = kit.createService({
      store: {
        ...store,
        async save(owner, bot, isCurrent) {
          if (full(bot)) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
          return kit.clock.track(store.save(owner, bot, isCurrent))
        },
      },
    })
    await service.start()
  }

  it('keeps the undo record until the completed move can be saved, including across a restart', async () => {
    let full = true
    await failWritesWhen((bot) => full && bot.tidy?.phase === 'moved')
    kit.write('a.pdf')
    sortInto('合同')
    const waiting = await confirm(await planned())
    const { companionId } = waiting
    const { planId, revision } = planOf(waiting)
    const save = { companionId, planId, saveRevision: revision }
    expect(home()).toEqual(['合同'])
    expect(waiting).toMatchObject({
      state: 'awaiting-confirmation', statusLabel: '整理记录待保存', needsCustomer: true,
      result: { phase: 'save-pending' },
    })
    expect(await service.continueTidyPlan(save)).toMatchObject({ ok: false })
    full = false
    kit.write('b.jpg')
    await kit.clock.advance(8 * day)
    expect(await service.runNow({ companionId, clientRequestId: requestId() })).toMatchObject({ ok: false })
    expect(await service.chooseTidyFolder({ companionId, place: 'desktop', clientRequestId: requestId() })).toMatchObject({ ok: false })
    expect(unwrap(await service.continueTidyPlan(save))).toMatchObject({ statusLabel: '已整理 1 个文件' })
    const changed = unwrap(await service.chooseTidyFolder({ companionId, place: 'desktop', clientRequestId: requestId() }))
    expect(changed.history).toContainEqual(expect.objectContaining({ runId: planId, restorable: true }))
    await restart()
    unwrap(await service.restoreTidyPlan({ companionId, planId }))
    await until(read(companionId), (bot) => bot.state === 'idle')
    expect(home()).toEqual(['a.pdf', 'b.jpg'])
    expect(kit.requests).toHaveLength(1)
  })

  it('only saves on retry after the target names could not be recorded', async () => {
    let disk: 'ready' | 'full' | 'cleared' = 'ready'
    await failWritesWhen(({ tidy }) => {
      if (disk === 'ready' && tidy?.phase === 'moving' && tidy.journal?.moves[0]?.reserved) disk = 'full'
      return disk === 'full'
    })
    kit.write('a.pdf')
    sortInto('合同')
    const waiting = await confirm(await planned())
    const { companionId } = waiting
    const { planId, revision } = planOf(waiting)
    const save = { companionId, planId, saveRevision: revision }
    expect(planOf(waiting).phase).toBe('save-pending')
    expect(home()).toEqual(['a.pdf'])
    disk = 'cleared'
    expect(await service.continueTidyPlan({ ...save, saveRevision: revision + 1 })).toMatchObject({ ok: false })
    const saved = unwrap(await service.continueTidyPlan(save))
    expect(saved).toMatchObject({ result: { phase: 'moved', notMoved: [{ name: 'a.pdf' }] } })
    expect(await service.continueTidyPlan(save)).toMatchObject({ ok: false })
    expect(home()).toEqual(['a.pdf'])
    unwrap(await service.continueTidyPlan({ companionId, planId }))
    await until(read(companionId), (bot) => bot.state === 'idle')
    expect(home()).toEqual(['合同'])
    expect(kit.requests).toHaveLength(1)
  })

  it('only saves the skipped file on retry even if a shorter numbered name is now free', async () => {
    let full = true
    await failWritesWhen(({ tidy }) => full && tidy?.phase === 'moved')
    const name = 'x'.repeat(251)
    kit.write(name, 'original')
    const folder = path.join(kit.downloads, '合同')
    fs.mkdirSync(folder)
    kit.write(path.join('合同', name), 'existing')
    for (let i = 2; i <= 9; i += 1) kit.write(path.join('合同', `${name} (${i})`), 'existing')
    sortInto('合同')
    const waiting = await confirm(await planned())
    const { companionId } = waiting
    const { planId, revision } = planOf(waiting)
    expect(planOf(waiting).phase).toBe('save-pending')
    full = false
    fs.renameSync(path.join(folder, `${name} (2)`), path.join(folder, 'other'))
    const saved = unwrap(await service.continueTidyPlan({ companionId, planId, saveRevision: revision }))
    expect(planOf(saved).notMoved).toMatchObject([{ name, reason: expect.stringContaining('文件名过长') }])
    expect(fs.readFileSync(path.join(kit.downloads, name), 'utf8')).toBe('original')
    expect(fs.existsSync(path.join(folder, `${name} (2)`))).toBe(false)
    expect(kit.requests).toHaveLength(1)
  })

  it('retains the exact partial move and new folders when two save clicks race', async () => {
    let disk: 'ready' | 'full' | 'cleared' = 'ready'
    await failWritesWhen(({ tidy }) => {
      if (disk === 'ready' && tidy?.journal?.createdFolders.length === 2) disk = 'full'
      return disk === 'full'
    })
    for (const name of ['a.txt', 'b.txt', 'c.txt']) kit.write(name)
    kit.answer = async (request) => {
      await request.onHandedOver({ group: 'g', model: 'm' })
      return JSON.stringify({ folders: [{ name: '甲', files: [1] }, { name: '乙', files: [2, 3] }] })
    }
    const waiting = await confirm(await planned())
    const { companionId } = waiting
    const { planId, revision, files } = planOf(waiting)
    expect(planOf(waiting).phase).toBe('save-pending')
    expect(fs.readdirSync(path.join(kit.downloads, '甲'))).toEqual([files[0]!.name])
    expect(fs.readdirSync(path.join(kit.downloads, '乙'))).toEqual([])
    disk = 'cleared'
    const save = { companionId, planId, saveRevision: revision }
    const replies = await Promise.all([service.continueTidyPlan(save), service.continueTidyPlan(save)])
    expect(replies.filter(({ ok }) => ok)).toHaveLength(1)
    const saved = unwrap(await read(companionId)())
    expect(planOf(saved).notMoved.map(({ fileId }) => fileId)).toEqual(files.slice(1).map(({ fileId }) => fileId))
    await restart()
    unwrap(await service.restoreTidyPlan({ companionId, planId }))
    const restored = await until(read(companionId), (bot) => bot.state === 'idle')
    expect(restored).toMatchObject({ statusLabel: '已还原 1 个文件', result: { processedCount: 1 } })
    expect(home()).toEqual(['a.txt', 'b.txt', 'c.txt'])
    expect(kit.requests).toHaveLength(1)
  })

  it('keeps an unfinished journal in history if a plan must be replaced', async () => {
    kit.write('a.pdf')
    sortInto('合同')
    const { companionId } = await confirm(await planned())
    const store = createBotStore({ userDataPath: kit.userData, storage: kit.storage })
    const { bots } = await store.load({ realmId: 'xm-account', userId: '7' })
    const bot = bots.find((item) => item.botId === companionId)!
    for (const phase of ['moving', 'restoring'] as const) {
      const tidy = { ...bot.tidy!, phase }
      const archived = archiveTidy({ ...bot, tidy })
      expect(archived.undo).toEqual([{ planId: tidy.planId, journal: tidy.journal, neverMoved: [] }])
    }
  })

  it('offers to save the restore record even if reopening could not write it either', async () => {
    kit.write('a.pdf')
    sortInto('合同')
    const moved = await confirm(await planned())
    const { companionId } = moved
    const { planId } = planOf(moved)
    let full = true
    const fails = ({ tidy }: StoredBot) => full && tidy?.phase === 'restored'
    await failWritesWhen(fails)
    unwrap(await service.restoreTidyPlan({ companionId, planId }))
    const waiting = await until(read(companionId), (bot) => bot.state !== 'running')
    expect(waiting).toMatchObject({ statusLabel: '还原记录待保存', result: { phase: 'save-pending' } })
    expect(home()).toEqual(['a.pdf'])
    await failWritesWhen(fails)
    const reopened = unwrap(await read(companionId)())
    expect(reopened).toMatchObject({ statusLabel: '还原记录待保存', result: { phase: 'save-pending' } })
    full = false
    const saved = unwrap(await service.continueTidyPlan({ companionId, planId, saveRevision: planOf(reopened).revision }))
    expect(saved).toMatchObject({ statusLabel: '已还原 1 个文件', result: { phase: 'restored' } })
    expect(home()).toEqual(['a.pdf'])
    expect(kit.requests).toHaveLength(1)
  })
})

describe('moves that were not restored', () => {
  it('keeps the original restore destination and memories when the customer changes folders', async () => {
    kit.write('a.pdf')
    sortInto('合同')
    const plan = await planned()
    const { companionId } = plan
    const choose = () => service.chooseTidyFolder({ companionId, place: 'desktop', clientRequestId: requestId() })
    expect(await choose()).toMatchObject({ ok: false })
    unwrap(await service.saveMemory({ companionId, text: '先按年份分组' }))
    const moved = await confirm(plan)
    const { planId } = planOf(moved)
    const next = unwrap(await choose())
    expect(next).toMatchObject({
      scheduleEnabled: false, folder: { displayName: '桌面' }, memories: moved.memories,
      history: [{ runId: planId, restorable: true }],
    })
    await restart()
    unwrap(await service.restoreTidyPlan({ companionId, planId }))
    const restored = await until(read(companionId), (bot) => bot.state === 'idle')
    expect(restored.history[0]?.summary).toBe('已还原 1 个文件')
    expect(home()).toEqual(['a.pdf'])
    expect(fs.readdirSync(kit.desktop!)).toEqual([])
    expect(kit.requests).toHaveLength(1)
  })

  it('can still be put back after the next scheduled run found nothing, and after a restart', async () => {
    kit.write('a.pdf')
    sortInto('合同')
    const moved = await confirm(await planned())
    const { companionId } = moved
    const { planId } = planOf(moved)
    await kit.clock.advance(8 * day)
    const later = await until(read(companionId), ({ currentRun }) => currentRun?.summary === '没有需要整理的文件')
    expect(later.history.filter(({ restorable }) => restorable).map(({ runId }) => runId)).toEqual([planId])
    await restart()
    unwrap(await service.restoreTidyPlan({ companionId, planId }))
    const restored = await until(read(companionId), ({ state }) => state === 'idle')
    expect(home()).toEqual(['a.pdf'])
    expect(restored.history.find(({ runId }) => runId === planId)).toMatchObject({ summary: '已还原 1 个文件' })
    expect(restored.history.some(({ restorable }) => restorable)).toBe(false)
  })

  it('keeps every earlier batch, whichever order they are put back in', async () => {
    kit.write('a.pdf')
    sortInto('合同')
    const first = await confirm(await planned())
    const { companionId } = first
    kit.write('b.jpg')
    sortInto('照片')
    unwrap(await service.runNow({ companionId, clientRequestId: requestId() }))
    const second = await confirm(await until(read(companionId), ({ state }) => state === 'awaiting-confirmation'))
    unwrap(await service.restoreTidyPlan({ companionId, planId: planOf(first).planId }))
    await until(read(companionId), ({ state }) => state === 'idle')
    expect(home()).toEqual(['a.pdf', '照片'])
    unwrap(await service.restoreTidyPlan({ companionId, planId: planOf(second).planId }))
    await until(read(companionId), ({ state }) => state === 'idle')
    expect(home()).toEqual(['a.pdf', 'b.jpg'])
  })

  it('does not run on schedule while part of a plan is still waiting to be moved', async () => {
    kit.write('a.pdf')
    sortInto('合同')
    const detail = await planned()
    kit.write('a.pdf', '客户刚改过，大小不一样了')
    const { companionId } = detail
    expect((await confirm(detail)).statusLabel).toBe('整理未完成')
    await kit.clock.advance(8 * day)
    await settle()
    const later = unwrap(await read(companionId)())
    expect(later.history[0]).toMatchObject({ outcome: 'skipped-awaiting-customer', summary: '未运行，上次待确认' })
    expect(kit.requests).toHaveLength(1)
  })
})

describe('names and accounts', () => {
  it('allows immediate undo when the first move takes the last usable numbered name', async () => {
    const stem = 'a'.repeat(247)
    const first = `${stem}.txt`
    const second = `${stem} (2).txt`
    kit.write(first, 'first')
    kit.write(second, 'second')
    const newer = new Date('2026-12-02T00:00:00Z')
    fs.utimesSync(path.join(kit.downloads, first), newer, newer)
    const folder = path.join(kit.downloads, '合同')
    fs.mkdirSync(folder)
    kit.write(path.join('合同', first), 'existing')
    kit.answer = async (request) => {
      await request.onHandedOver({ group: 'g', model: 'm' })
      return JSON.stringify({ folders: [{ name: '合同', files: [1, 2] }] })
    }

    const moved = await confirm(await planned())
    expect(moved).toMatchObject({
      statusLabel: '整理未完成',
      result: { phase: 'moved', notMoved: [{ name: second, reason: '重名后加编号会使文件名过长，已留在原处' }] },
    })
    expect(fs.readFileSync(path.join(folder, second), 'utf8')).toBe('first')
    expect(fs.readFileSync(path.join(kit.downloads, second), 'utf8')).toBe('second')
    const { companionId } = moved
    unwrap(await service.restoreTidyPlan({ companionId, planId: planOf(moved).planId }))
    const restored = await until(read(companionId), ({ state }) => state === 'idle')
    expect(restored.statusLabel).toBe('已还原 1 个文件')
    expect(fs.readdirSync(folder)).toEqual([first])
    expect(fs.readFileSync(path.join(folder, first), 'utf8')).toBe('existing')
    expect(fs.readFileSync(path.join(kit.downloads, first), 'utf8')).toBe('first')
    expect(fs.readFileSync(path.join(kit.downloads, second), 'utf8')).toBe('second')
    expect(kit.requests).toHaveLength(1)
  })

  it.runIf(process.platform !== 'win32')('skips a file whose name contains a backslash and tidies the rest', async () => {
    kit.write('a.pdf')
    kit.write('旧\\资料.txt')
    sortInto('合同')
    const moved = await confirm(await planned())
    expect(planOf(moved).files.map(({ name }) => name)).toEqual(['a.pdf'])
    expect(fs.existsSync(path.join(kit.downloads, '合同', 'a.pdf'))).toBe(true)
  })

  it('keeps waiting for the answer when the same person signs in again', async () => {
    kit.write('a.pdf')
    let release!: (answer: string) => void
    kit.answer = async (request) => {
      await request.onHandedOver({ group: 'g', model: 'm' })
      return new Promise((resolve) => { release = resolve })
    }
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    unwrap(await service.runNow({ companionId, clientRequestId: requestId() }))
    while (!release) await settle()
    const before = unwrap(await service.getOverview()).sessionRevision
    kit.signIn('7')
    expect(unwrap(await service.getOverview()).sessionRevision).toBeGreaterThan(before)
    release(JSON.stringify({ folders: [{ name: '合同', files: [1] }] }))
    await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
    expect(kit.requests).toHaveLength(1)
  })

  it('follows the new time when the customer changes it at the very moment it is due', async () => {
    kit.write('a.pdf')
    sortInto('合同')
    const { companionId } = await planned()
    const { planId, revision } = planOf(unwrap(await read(companionId)()))
    unwrap(await service.confirmTidyPlan({ companionId, planId, revision }))
    await until(read(companionId), ({ state }) => state === 'idle')
    await kit.clock.advance(day)
    const scheduled = unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '10:01' } }))
    expect(scheduled.nextRunAt).toBe(new Date(kit.clock.now().getTime() + 60_000).toISOString())
    kit.write('b.pdf')
    const change = service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '23:00' } })
    await kit.clock.advance(2 * 60_000)
    unwrap(await change)
    await settle()
    expect(kit.requests).toHaveLength(1)
  })
})
