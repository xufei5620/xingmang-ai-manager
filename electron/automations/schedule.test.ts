import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  isAutomationSchedule, isLocalSlot, latestSlot, localSlot, nextRunAt, nextSlot, resolveAfter, startDelayMs,
  type AutomationSchedule,
} from './schedule'

const originalTimeZone = process.env.TZ

function setTimeZone(value: string | undefined): void {
  if (value === undefined) delete process.env.TZ
  else process.env.TZ = value
}

beforeEach(() => setTimeZone('Asia/Shanghai'))
afterEach(() => setTimeZone(originalTimeZone))

const daily: AutomationSchedule = { frequency: 'daily', time: '09:00' }

describe('automation schedule', () => {
  it('finds the latest and the next slot of a daily task', () => {
    const now = new Date(2026, 11, 26, 10, 0)
    expect(latestSlot(daily, now)?.slot).toBe('2026-12-26 09:00')
    expect(nextSlot(daily, localSlot(now), now)?.slot).toBe('2026-12-27 09:00')
  })

  it('does not count a slot before its start delay has passed', () => {
    const now = new Date(2026, 11, 26, 9, 1)
    expect(latestSlot(daily, now, 120_000)?.slot).toBe('2026-12-25 09:00')
    expect(nextSlot(daily, '2026-12-25 09:00', now, 120_000)?.slot).toBe('2026-12-26 09:00')
  })

  it('skips Saturday and Sunday for workdays', () => {
    const saturday = new Date(2026, 11, 26, 10, 0)
    const workdays: AutomationSchedule = { frequency: 'workdays', time: '08:30' }
    expect(latestSlot(workdays, saturday)?.slot).toBe('2026-12-25 08:30')
    expect(nextSlot(workdays, localSlot(saturday), saturday)?.slot).toBe('2026-12-28 08:30')
  })

  it('treats weekday 7 as Sunday', () => {
    const now = new Date(2026, 11, 26, 10, 0)
    expect(nextSlot({ frequency: 'weekly', weekday: 7, time: '08:00' }, localSlot(now), now)?.slot).toBe('2026-12-27 08:00')
  })

  it.each([
    [new Date(2027, 1, 10), '2027-02-28 20:00'],
    [new Date(2028, 1, 10), '2028-02-29 20:00'],
    [new Date(2027, 3, 10), '2027-04-30 20:00'],
    [new Date(2027, 4, 10), '2027-05-31 20:00'],
  ])('runs a day-31 task on the last day of a short month (%s)', (now, slot) => {
    expect(nextSlot({ frequency: 'monthly', day: 31, time: '20:00' }, localSlot(now), now)?.slot).toBe(slot)
  })

  it('gives the hour repeated by daylight saving time a single slot', () => {
    setTimeZone('America/New_York')
    const schedule: AutomationSchedule = { frequency: 'daily', time: '01:30' }
    const first = new Date('2026-11-01T05:40:00Z')
    const second = new Date('2026-11-01T06:40:00Z')
    expect(localSlot(first)).toBe(localSlot(second))
    expect(latestSlot(schedule, first)?.slot).toBe('2026-11-01 01:30')
    expect(latestSlot(schedule, second)?.slot).toBe('2026-11-01 01:30')
  })

  it('still runs once when daylight saving time removes the hour', () => {
    setTimeZone('America/New_York')
    const now = new Date('2026-03-08T16:00:00Z')
    expect(latestSlot({ frequency: 'daily', time: '02:30' }, now)?.slot).toBe('2026-03-08 02:30')
  })

  it('starts over when the stored slot was written under a wrong clock', () => {
    const now = new Date(2026, 11, 26, 10, 0)
    expect(resolveAfter('2030-01-01 09:00', now)).toBe('2026-12-26 10:00')
    expect(resolveAfter('2026-12-26 22:00', now)).toBe('2026-12-26 22:00')
    expect(nextRunAt(daily, '2030-01-01 09:00', now)).toBe(new Date(2026, 11, 27, 9, 0).toISOString())
  })

  it('accepts only the documented shapes', () => {
    expect(isAutomationSchedule(daily)).toBe(true)
    expect(isAutomationSchedule({ frequency: 'weekly', weekday: 7, time: '23:59' })).toBe(true)
    for (const value of [
      null, [], {}, { frequency: 'daily', time: '9:00' }, { frequency: 'daily', time: '24:00' },
      { ...daily, extra: 1 }, { frequency: 'weekly', weekday: 0, time: '09:00' }, { frequency: 'weekly', time: '09:00' },
      { frequency: 'monthly', day: 32, time: '09:00' }, { frequency: 'monthly', day: 1.5, time: '09:00' },
      { frequency: 'hourly', time: '09:00' },
    ]) expect(isAutomationSchedule(value)).toBe(false)
    expect(isLocalSlot('2026-12-26 09:00')).toBe(true)
    expect(isLocalSlot('2026-13-26 09:00')).toBe(false)
  })

  it('spreads start times over three minutes and keeps each one stable', () => {
    const delays = Array.from({ length: 300 }, (_, index) => startDelayMs(`task-${index}`))
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(0)
    expect(Math.max(...delays)).toBeLessThan(180_000)
    for (let part = 0; part < 6; part += 1) {
      expect(delays.filter((delay) => Math.floor(delay / 30_000) === part).length).toBeGreaterThan(20)
    }
    expect(startDelayMs('task-1')).toBe(startDelayMs('task-1'))
  })
})

const time = fc.tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
  .map(([hours, minutes]) => `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`)
const schedules: fc.Arbitrary<AutomationSchedule> = fc.oneof(
  fc.record({ frequency: fc.constantFrom('daily' as const, 'workdays' as const), time }),
  fc.record({ frequency: fc.constant('weekly' as const), weekday: fc.constantFrom(1 as const, 2 as const, 3 as const, 4 as const, 5 as const, 6 as const, 7 as const), time }),
  fc.record({ frequency: fc.constant('monthly' as const), day: fc.integer({ min: 1, max: 31 }), time }),
)

describe('automation schedule with random inputs', () => {
  it('always has a next slot that is later than the latest one', () => {
    fc.assert(fc.property(schedules, fc.date({ min: new Date(2024, 0, 1), max: new Date(2040, 0, 1), noInvalidDate: true }), (schedule, now) => {
      const latest = latestSlot(schedule, now)
      const next = nextSlot(schedule, latest?.slot ?? '', now)
      expect(latest).not.toBeNull()
      expect(next).not.toBeNull()
      expect(next!.slot > latest!.slot).toBe(true)
      expect(latest!.at.getTime()).toBeLessThanOrEqual(now.getTime())
      expect(next!.at.getTime()).toBeGreaterThan(now.getTime())
    }))
  })
})
