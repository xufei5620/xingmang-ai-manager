import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
