import { describe, expect, it, vi } from 'vitest'
import { localSlot, type AutomationSchedule, type SlotMark } from './schedule'
import { createTaskScheduler, type DueTask, type DueTaskOutcome } from './scheduler'

const daily: AutomationSchedule = { frequency: 'daily', time: '09:00' }

function createFixture(start: Date, onDue: (due: DueTask) => DueTaskOutcome | Promise<DueTaskOutcome> = () => 'claimed', delay = 0, onClockCorrected: (mark: SlotMark) => void | Promise<void> = () => undefined) {
  let current = start.getTime()
  let timer: { callback: () => void; at: number } | null = null
  const due: DueTask[] = []
  const errors: unknown[] = []
  const corrected: SlotMark[] = []
  const scheduler = createTaskScheduler({
    now: () => new Date(current),
    setTimer(callback, delayMs) {
      const own = { callback, at: current + delayMs }
      timer = own
      return () => { if (timer === own) timer = null }
    },
    startDelay: () => delay,
    onDue(task) {
      due.push(task)
      return onDue(task)
    },
    onClockCorrected: (_taskId, mark) => {
      corrected.push(mark)
      return onClockCorrected(mark)
    },
    onError: (error) => errors.push(error),
  })
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
  return {
    scheduler,
    due,
    errors,
    corrected,
    hasTimer: () => timer !== null,
    now: () => new Date(current),
    /** 正常过时间：到了哪个定时器就响哪个。 */
    async advanceTo(target: Date) {
      while (timer && timer.at <= target.getTime()) {
        const { callback, at } = timer
        timer = null
        current = Math.max(current, at)
        callback()
        await settle()
      }
      current = target.getTime()
    },
    /** 时钟已经跳了，定时器还没响。 */
    sleepUntil(target: Date) { current = target.getTime() },
    /** 睡眠或改时间：时钟跳了，定时器过一会儿才响。 */
    async jumpTo(target: Date) {
      current = target.getTime()
      const callback = timer?.callback
      timer = null
      callback?.()
      await settle()
    },
  }
}

describe('task scheduler', () => {
  it('fires each slot once while the computer stays on', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 0))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 28, 10, 0))
    expect(fixture.due.map(({ slot, late }) => [slot, late])).toEqual([
      ['2026-12-26 09:00', false], ['2026-12-27 09:00', false], ['2026-12-28 09:00', false],
    ])
  })

  it('waits for the start delay', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59), undefined, 150_000)
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 2, 29))
    expect(fixture.due).toHaveLength(0)
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 2, 31))
    expect(fixture.due).toMatchObject([{ slot: '2026-12-26 09:00', late: false }])
  })

  it('makes up only the most recent slot after sleeping for days', async () => {
    const fixture = createFixture(new Date(2026, 11, 20, 10, 0))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.jumpTo(new Date(2026, 11, 26, 15, 0))
    await fixture.advanceTo(new Date(2026, 11, 26, 16, 0))
    expect(fixture.due).toMatchObject([{ slot: '2026-12-26 09:00', late: true }])
  })

  it('gives the network half a minute after waking up, however often it is woken', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 0))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 8, 30, 10))
    // 醒来的通知比定时器先到。
    fixture.sleepUntil(new Date(2026, 11, 26, 9, 30))
    fixture.scheduler.wake()
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 30, 20))
    fixture.scheduler.wake()
    fixture.scheduler.arm('b', { schedule: { frequency: 'daily', time: '20:00' }, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 30, 29))
    fixture.scheduler.wake()
    expect(fixture.due).toHaveLength(0)
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 30, 30))
    expect(fixture.due).toMatchObject([{ slot: '2026-12-26 09:00', late: true }])
  })

  it('waits when the route listener reports online just before the resume listener', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 8, 59, 58))
    fixture.sleepUntil(new Date(2026, 11, 26, 9, 0, 1))
    fixture.scheduler.wake()
    fixture.scheduler.resumed()
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 0, 30))
    expect(fixture.due).toHaveLength(0)
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 0, 31))
    expect(fixture.due).toMatchObject([{ slot: '2026-12-26 09:00' }])
  })

  it('waits after a nap too short for the timer to notice', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 8, 59, 30))
    fixture.sleepUntil(new Date(2026, 11, 26, 9, 0, 0))
    fixture.scheduler.resumed()
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 0, 20))
    fixture.scheduler.resumed()
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 0, 29))
    expect(fixture.due).toHaveLength(0)
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 0, 30))
    expect(fixture.due).toMatchObject([{ slot: '2026-12-26 09:00', late: false }])
  })

  it('still notices the sleep when a task is changed first after waking up', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 0))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 8, 30, 10))
    fixture.sleepUntil(new Date(2026, 11, 26, 9, 30))
    fixture.scheduler.arm('b', { schedule: daily, after: '2026-12-26 08:00' })
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 30, 29))
    expect(fixture.due).toHaveLength(0)
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 30, 31))
    expect(fixture.due).toHaveLength(2)
  })

  it('does not take a timer that is a second or two late for a sleep', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 8, 59, 30))
    await fixture.jumpTo(new Date(2026, 11, 26, 9, 0, 2))
    expect(fixture.due).toMatchObject([{ slot: '2026-12-26 09:00', late: false }])
  })

  it('does not wait for a moment that moved a year away when the clock is set back right after waking up', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 0))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 8, 30))
    await fixture.jumpTo(new Date(2027, 11, 26, 8, 40))
    fixture.sleepUntil(new Date(2026, 11, 26, 8, 40, 5))
    fixture.scheduler.wake()
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 0))
    expect(fixture.due).toMatchObject([{ slot: '2026-12-26 09:00', late: false }])
  })

  it('does not make up slots from before the task was enabled', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 9, 30))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 23, 0))
    expect(fixture.due).toHaveLength(0)
  })

  it('does not repeat a slot when the clock is set back', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 10))
    await fixture.jumpTo(new Date(2026, 11, 26, 8, 0))
    await fixture.advanceTo(new Date(2026, 11, 26, 12, 0))
    expect(fixture.due).toHaveLength(1)
  })

  it('keeps running every day after the clock was once a year ahead, across a restart', async () => {
    const wrong = { schedule: daily, after: '2027-12-26 09:00' }
    const first = createFixture(new Date(2026, 11, 26, 8, 0))
    first.scheduler.arm('a', wrong)
    await first.advanceTo(new Date(2026, 11, 26, 12, 0))
    expect(first.corrected).toEqual([{ after: '2026-12-26 08:00', before: '2027-12-26 09:00' }])
    const second = createFixture(new Date(2026, 11, 26, 13, 0))
    second.scheduler.arm('a', { ...first.corrected[0], schedule: daily, after: first.due[0].slot })
    await second.advanceTo(new Date(2026, 11, 28, 12, 0))
    expect([...first.due, ...second.due].map(({ slot, late }) => [slot, late])).toEqual([
      ['2026-12-26 09:00', false], ['2026-12-27 09:00', false], ['2026-12-28 09:00', false],
    ])
    expect(second.corrected).toHaveLength(0)
  })

  it('does not repeat today when the computer starts years in the past until it is online', async () => {
    const fixture = createFixture(new Date(2020, 0, 1, 0, 0))
    fixture.scheduler.arm('a', { schedule: daily, after: '2026-12-26 09:00' })
    await fixture.advanceTo(new Date(2020, 0, 1, 0, 2))
    await fixture.jumpTo(new Date(2026, 11, 26, 10, 0))
    await fixture.advanceTo(new Date(2026, 11, 27, 10, 0))
    expect(fixture.due.map(({ slot }) => slot)).toEqual(['2026-12-27 09:00'])
    expect(fixture.corrected.at(-1)).toEqual({ after: '2026-12-26 09:00' })
  })

  it('tries again until the claim is stored', async () => {
    let failures = 2
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59), () => (failures-- > 0 ? 'retry' : 'claimed'))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 30))
    expect(fixture.due).toHaveLength(3)
  })

  it('reports a failed claim and keeps the other tasks running', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59), (due) => {
      if (due.taskId === 'a') throw new Error('disk')
      return 'claimed'
    })
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    fixture.scheduler.arm('b', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 0, 30))
    expect(fixture.errors).toHaveLength(1)
    expect(fixture.due.filter(({ taskId }) => taskId === 'b')).toHaveLength(1)
  })

  it('never asks twice while the first claim is still pending', async () => {
    const pending = vi.fn(() => new Promise<DueTaskOutcome>(() => undefined))
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59), pending)
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 10, 0))
    expect(pending).toHaveBeenCalledTimes(1)
  })

  it('stores a clock correction before the claim, so a restart does not repeat the slot', async () => {
    let stored: SlotMark = { after: '2020-01-01 00:00', before: '2026-12-26 09:00' }
    const claimSlot = (due: DueTask): DueTaskOutcome => {
      stored = { ...stored, after: due.slot }
      return 'claimed'
    }
    const first = createFixture(new Date(2026, 11, 27, 10, 0), claimSlot, 0, async (mark) => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      stored = mark
    })
    first.scheduler.arm('a', { schedule: daily, ...stored })
    await first.advanceTo(new Date(2026, 11, 27, 10, 1))
    await vi.waitFor(() => expect(first.due).toHaveLength(1))
    expect(stored).toEqual({ after: '2026-12-27 09:00' })
    const second = createFixture(new Date(2026, 11, 27, 11, 0), claimSlot)
    second.scheduler.arm('a', { schedule: daily, ...stored })
    await second.advanceTo(new Date(2026, 11, 27, 23, 0))
    expect(second.due).toHaveLength(0)
  })

  it('still claims when the correction cannot be stored', async () => {
    const fixture = createFixture(new Date(2026, 11, 27, 10, 0), undefined, 0, () => { throw new Error('disk') })
    fixture.scheduler.arm('a', { schedule: daily, after: '2020-01-01 00:00', before: '2026-12-26 09:00' })
    await fixture.advanceTo(new Date(2026, 11, 27, 10, 1))
    expect(fixture.errors).toHaveLength(1)
    expect(fixture.due.map(({ slot }) => slot)).toEqual(['2026-12-27 09:00'])
  })

  it('does not write a correction over a task that was changed in the meantime', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 0))
    fixture.scheduler.arm('a', { schedule: daily, after: '2027-12-26 09:00' })
    fixture.scheduler.wake()
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 8, 30))
    expect(fixture.corrected).toHaveLength(0)
  })

  it('asks once per task when a callback wakes the scheduler', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59), () => {
      fixture.scheduler.wake()
      return new Promise<DueTaskOutcome>(() => undefined)
    })
    for (const taskId of ['a', 'b', 'c']) fixture.scheduler.arm(taskId, { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 10))
    expect(fixture.due.map(({ taskId }) => taskId).sort()).toEqual(['a', 'b', 'c'])
  })

  it('counts a claim that was still being stored while the clock was wrong', async () => {
    let finish: (outcome: DueTaskOutcome) => void = () => undefined
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59), () => new Promise((resolve) => { finish = resolve }))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 9, 1))
    await fixture.jumpTo(new Date(2025, 11, 26, 9, 2))
    finish('claimed')
    await fixture.jumpTo(new Date(2025, 11, 26, 9, 3))
    await fixture.jumpTo(new Date(2026, 11, 26, 9, 10))
    await fixture.advanceTo(new Date(2026, 11, 26, 23, 0))
    expect(fixture.due.map(({ slot }) => slot)).toEqual(['2026-12-26 09:00'])
  })

  it('keeps a schedule changed during the claim', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 59), (due) => {
      if (due.slot.endsWith('09:00')) {
        fixture.scheduler.arm('a', { schedule: { frequency: 'daily', time: '10:00' }, after: localSlot(fixture.now()) })
      }
      return 'claimed'
    })
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    await fixture.advanceTo(new Date(2026, 11, 26, 23, 0))
    expect(fixture.due.map(({ slot }) => slot)).toEqual(['2026-12-26 09:00', '2026-12-26 10:00'])
  })

  it('stops after cancel and dispose', async () => {
    const fixture = createFixture(new Date(2026, 11, 26, 8, 0))
    fixture.scheduler.arm('a', { schedule: daily, after: localSlot(fixture.now()) })
    fixture.scheduler.cancel('a')
    expect(fixture.hasTimer()).toBe(false)
    fixture.scheduler.arm('b', { schedule: daily, after: localSlot(fixture.now()) })
    fixture.scheduler.dispose()
    fixture.scheduler.arm('c', { schedule: daily, after: localSlot(fixture.now()) })
    expect(fixture.hasTimer()).toBe(false)
    expect(fixture.due).toHaveLength(0)
  })
})
