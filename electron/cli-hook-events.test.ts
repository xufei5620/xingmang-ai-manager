import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FAILURE_QUIET_MS,
  LONG_TURN_MS,
  WAITING_QUIET_MS,
  createCliHookEventMonitor,
  createCliTurnTracker,
  parseCliHookEvent,
  type CliHookEvent,
} from './cli-hook-events'
import type { TerminalNotice } from './platform/notifications'

const temporaryDirectories: string[] = []
const firstScope = 'a'.repeat(32)
const nextScope = 'b'.repeat(32)

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-cli-events-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  while (temporaryDirectories.length) {
    fs.rmSync(temporaryDirectories.pop() as string, { recursive: true, force: true })
  }
})

function event(partial: Partial<CliHookEvent>): CliHookEvent {
  return { tool: 'claude', event: 'started', session: 's', at: 1_000_000, ...partial }
}

describe('parseCliHookEvent', () => {
  it('rebuilds a record from the allowed fields only', () => {
    const parsed = parseCliHookEvent(JSON.stringify({ version: 1, tool: 'claude', event: 'failed', reason: 'auth', session: 'a', at: 5, message: 'ignored' }))
    expect(parsed).toEqual({ tool: 'claude', event: 'failed', reason: 'auth', session: 'a', at: 5 })
  })

  it('rejects malformed notification scopes instead of treating them as missing', () => {
    for (const notificationScope of [null, 42, [firstScope], {}, '', firstScope.toUpperCase(), firstScope.slice(1), firstScope + '0', firstScope + '\n']) {
      expect(parseCliHookEvent(JSON.stringify({ version: 1, ...event({}), notificationScope }))).toBeNull()
    }
  })

  it('preserves random lower-case 16-byte scope strings unchanged and rejects appended text', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 16, maxLength: 16 }), fc.string({ minLength: 1 }), (bytes, suffix) => {
      const notificationScope = Buffer.from(bytes).toString('hex')
      const value = { version: 1, ...event({}), notificationScope }
      expect(parseCliHookEvent(JSON.stringify(value))?.notificationScope).toBe(notificationScope)
      expect(parseCliHookEvent(JSON.stringify({ ...value, notificationScope: notificationScope + suffix }))).toBeNull()
    }))
  })

  it('keeps the start time a Codex finished record carries', () => {
    expect(parseCliHookEvent(JSON.stringify({ version: 1, tool: 'codex', event: 'finished', session: 't', at: 90, startedAt: 30 })))
      .toEqual({ tool: 'codex', event: 'finished', session: 't', at: 90, startedAt: 30 })
    expect(parseCliHookEvent(JSON.stringify({ version: 1, tool: 'codex', event: 'finished', session: 't', at: 90 })))
      .toEqual({ tool: 'codex', event: 'finished', session: 't', at: 90 })
  })

  it('accepts the Grok turn id and the release-only kinds', () => {
    expect(parseCliHookEvent(JSON.stringify({ version: 1, tool: 'grok', event: 'cancelled', session: 'g', turn: 'p-1', at: 5 })))
      .toEqual({ tool: 'grok', event: 'cancelled', session: 'g', turn: 'p-1', at: 5 })
    expect(parseCliHookEvent(JSON.stringify({ version: 1, tool: 'gemini', event: 'ended', session: '', at: 5 })))
      .toEqual({ tool: 'gemini', event: 'ended', session: '', at: 5 })
  })

  it('rejects anything outside the fixed vocabulary', () => {
    for (const value of [
      'nope',
      '[]',
      { version: 2, tool: 'claude', event: 'finished', session: '', at: 1 },
      { version: 1, tool: 'cursor', event: 'finished', session: '', at: 1 },
      { version: 1, tool: 'claude', event: 'cancelled', session: '', at: 1 },
      { version: 1, tool: 'codex', event: 'ended', session: '', at: 1 },
      { version: 1, tool: 'claude', event: 'started', session: 's', turn: 't', at: 1 },
      { version: 1, tool: 'grok', event: 'started', session: 's', turn: '../t', at: 1 },
      { version: 1, tool: 'codex', event: 'failed', reason: 'auth', session: '', at: 1 },
      { version: 1, tool: 'codex', event: 'waiting', session: '', at: 1 },
      { version: 1, tool: 'claude', event: 'finished', session: '', at: 10, startedAt: 11 },
      { version: 1, tool: 'claude', event: 'finished', session: '', at: 10, startedAt: '1' },
      { version: 1, tool: 'claude', event: 'exploded', session: '', at: 1 },
      { version: 1, tool: 'claude', event: 'failed', reason: '<b>free money</b>', session: '', at: 1 },
      { version: 1, tool: 'claude', event: 'finished', session: '../../x', at: 1 },
      { version: 1, tool: 'claude', event: 'finished', session: '', at: -1 },
    ]) {
      expect(parseCliHookEvent(typeof value === 'string' ? value : JSON.stringify(value))).toBeNull()
    }
  })
})

describe('createCliTurnTracker', () => {
  it('only reports a finished turn that ran for at least a minute', () => {
    const tracker = createCliTurnTracker()
    expect(tracker.observe(event({ event: 'started', at: 0 }))).toBeNull()
    expect(tracker.observe(event({ event: 'finished', at: LONG_TURN_MS - 1 }))).toBeNull()
    tracker.observe(event({ event: 'started', at: 100_000 }))
    expect(tracker.observe(event({ event: 'finished', at: 100_000 + LONG_TURN_MS }))).toEqual({ tool: 'claude', event: 'finished' })
    // 没有配对的「开始」（钩子是这一轮中途才写进去的）不算。
    expect(tracker.observe(event({ event: 'finished', at: 999_999_999 }))).toBeNull()
    expect(tracker.observe(event({ event: 'finished', session: '', at: 999_999_999 }))).toBeNull()
  })

  it('keeps sessions and tools apart', () => {
    const tracker = createCliTurnTracker()
    tracker.observe(event({ event: 'started', session: 'a', at: 0 }))
    tracker.observe(event({ event: 'started', session: 'b', at: LONG_TURN_MS }))
    expect(tracker.observe(event({ event: 'finished', session: 'b', at: LONG_TURN_MS + 10 }))).toBeNull()
    expect(tracker.observe(event({ tool: 'gemini', event: 'finished', session: 'a', at: LONG_TURN_MS * 2 }))).toBeNull()
    expect(tracker.observe(event({ event: 'finished', session: 'a', at: LONG_TURN_MS * 2 }))).toEqual({ tool: 'claude', event: 'finished' })
  })

  it('says the same failure reason at most once per half hour', () => {
    const tracker = createCliTurnTracker()
    const failed = (at: number, reason: 'billing' | 'auth' = 'billing') => tracker.observe(event({ event: 'failed', reason, at }))
    expect(failed(0)).toEqual({ tool: 'claude', event: 'failed', reason: 'billing' })
    expect(failed(FAILURE_QUIET_MS - 1)).toBeNull()
    expect(failed(10, 'auth')).toEqual({ tool: 'claude', event: 'failed', reason: 'auth' })
    expect(failed(FAILURE_QUIET_MS)).toEqual({ tool: 'claude', event: 'failed', reason: 'billing' })
  })

  it('reminds about a waiting tool at most once every two minutes', () => {
    const tracker = createCliTurnTracker()
    expect(tracker.observe(event({ event: 'waiting', at: 0 }))).toEqual({ tool: 'claude', event: 'waiting' })
    expect(tracker.observe(event({ event: 'waiting', at: WAITING_QUIET_MS - 1 }))).toBeNull()
    expect(tracker.observe(event({ tool: 'gemini', event: 'waiting', at: 1 }))).toEqual({ tool: 'gemini', event: 'waiting' })
    expect(tracker.observe(event({ event: 'waiting', at: WAITING_QUIET_MS }))).toEqual({ tool: 'claude', event: 'waiting' })
  })

  it('measures a Codex turn from the start time it carries', () => {
    const tracker = createCliTurnTracker()
    expect(tracker.observe(event({ tool: 'codex', event: 'finished', startedAt: 0, at: LONG_TURN_MS - 1 }))).toBeNull()
    expect(tracker.observe(event({ tool: 'codex', event: 'finished', startedAt: 0, at: LONG_TURN_MS }))).toEqual({ tool: 'codex', event: 'finished' })
    expect(tracker.observe(event({ tool: 'codex', event: 'finished', at: LONG_TURN_MS * 5 }))).toBeNull()
  })

  it('notifies about Grok like Claude Code', () => {
    const tracker = createCliTurnTracker()
    expect(tracker.observe(event({ tool: 'grok', event: 'failed', reason: 'auth' }))).toEqual({ tool: 'grok', event: 'failed', reason: 'auth' })
    expect(tracker.observe(event({ tool: 'grok', event: 'waiting' }))).toEqual({ tool: 'grok', event: 'waiting' })
    tracker.observe(event({ tool: 'grok', event: 'started', turn: 'p-1', at: 0 }))
    expect(tracker.observe(event({ tool: 'grok', event: 'finished', turn: 'p-1', at: LONG_TURN_MS }))).toEqual({ tool: 'grok', event: 'finished' })
  })

  it('ignores a late Grok cancel report from an earlier turn', () => {
    const tracker = createCliTurnTracker()
    tracker.observe(event({ tool: 'grok', event: 'started', turn: 'p-1', at: 0 }))
    tracker.observe(event({ tool: 'grok', event: 'started', turn: 'p-2', at: 10 }))
    expect(tracker.observe(event({ tool: 'grok', event: 'cancelled', turn: 'p-1', at: 20 }))).toBeNull()
    expect(tracker.observe(event({ tool: 'grok', event: 'finished', turn: 'p-1', at: LONG_TURN_MS * 2 }))).toBeNull()
    expect(tracker.observe(event({ tool: 'grok', event: 'finished', turn: 'p-2', at: LONG_TURN_MS + 10 }))).toEqual({ tool: 'grok', event: 'finished' })
  })

  it('forgets a turn that was cancelled or ended', () => {
    const tracker = createCliTurnTracker()
    tracker.observe(event({ event: 'started', at: 0 }))
    expect(tracker.observe(event({ event: 'ended', at: 1 }))).toBeNull()
    expect(tracker.observe(event({ event: 'finished', at: LONG_TURN_MS * 2 }))).toBeNull()
  })

  it('does not call a failed turn finished afterwards', () => {
    const tracker = createCliTurnTracker()
    tracker.observe(event({ event: 'started', at: 0 }))
    tracker.observe(event({ event: 'failed', reason: 'busy', at: LONG_TURN_MS }))
    expect(tracker.observe(event({ event: 'finished', at: LONG_TURN_MS * 2 }))).toBeNull()
  })
})

describe('createCliHookEventMonitor', () => {
  function write(directory: string, at: number, record: Record<string, unknown>, suffix = 'json'): string {
    const name = `${at}-42-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}.${suffix}`
    fs.writeFileSync(path.join(directory, name), JSON.stringify(record))
    return name
  }

  function setup(now: number, readNotificationScope?: () => string | null) {
    const directory = path.join(temporaryDirectory(), 'cli-events')
    const notices: Array<{ notice: TerminalNotice, key: string }> = []
    const events: CliHookEvent[] = []
    const monitor = createCliHookEventMonitor({
      directory,
      readNotificationScope,
      now: () => now,
      notify: (notice, key) => { notices.push({ notice, key }) },
      onEvent: (value) => { events.push(value) },
      watch: () => ({ close: vi.fn() }),
    })
    monitor.start()
    return { directory, notices, events, monitor }
  }

  it('delivers failures only to the originating login without sharing its quiet window', () => {
    const now = 20_000_000
    let current: string | null = null
    const { directory, notices, events, monitor } = setup(now, () => current)
    function fail(at: number, notificationScope?: string, reason = 'billing') {
      return write(directory, at, { version: 1, tool: 'claude', event: 'failed', reason, session: 's', at, notificationScope })
    }
    fail(now - 7, firstScope)
    monitor.sweep()
    expect(notices).toEqual([])
    current = firstScope
    const first = fail(now - 6, firstScope)
    monitor.sweep()
    current = nextScope
    fail(now - 5, firstScope, 'auth')
    fail(now - 4, undefined, 'auth')
    const next = fail(now - 3, nextScope)
    const auth = fail(now - 2, nextScope, 'auth')
    fail(now - 1, nextScope, 'auth')
    monitor.sweep()
    expect(notices.map(({ key }) => key)).toEqual([first, next, auth].map(name => `claude:failed:${name}`))
    expect(events).toHaveLength(7)
    expect(fs.readdirSync(directory)).toEqual([])
    monitor.dispose()
  })

  it('keeps waiting reminders and turn pairing within a login even when sessions are reused', () => {
    const now = 20_000_000
    let current = firstScope
    const { directory, notices, events, monitor } = setup(now, () => current)
    function record(at: number, kind: CliHookEvent['event'], notificationScope?: string) {
      return write(directory, at, { version: 1, tool: 'claude', event: kind, session: 's', at, notificationScope })
    }
    record(now - 2 * LONG_TURN_MS - 5, 'started', firstScope)
    const first = record(now - LONG_TURN_MS - 6, 'waiting', firstScope)
    monitor.sweep()
    current = nextScope
    record(now - LONG_TURN_MS - 5, 'finished', nextScope)
    record(now - LONG_TURN_MS - 4, 'waiting')
    const next = record(now - LONG_TURN_MS - 3, 'waiting', nextScope)
    record(now - LONG_TURN_MS - 2, 'started', nextScope)
    record(now - 2, 'ended', firstScope)
    const finished = record(now - 1, 'finished', nextScope)
    monitor.sweep()
    expect(notices.map(({ key }) => key)).toEqual([`claude:waiting:${first}`, `claude:waiting:${next}`, `claude:finished:${finished}`])
    expect(events).toHaveLength(8)
    monitor.dispose()
  })

  it('checks the scope of standalone Codex completions without needing a start record', () => {
    const now = 20_000_000
    const { directory, notices, events, monitor } = setup(now, () => nextScope)
    for (const [index, notificationScope] of [undefined, firstScope, nextScope].entries()) {
      const at = now - 2 + index
      write(directory, at, { version: 1, tool: 'codex', event: 'finished', session: 's', startedAt: at - LONG_TURN_MS, at, notificationScope })
    }
    monitor.sweep()
    expect(notices.map(({ notice }) => notice)).toEqual([{ tool: 'codex', event: 'finished' }])
    expect(events).toHaveLength(3)
    monitor.dispose()
  })

  it('hands every accepted record to the keep-awake listener, notice or not', () => {
    const now = 20_000_000
    const { directory, notices, events, monitor } = setup(now)
    write(directory, now - 2, { version: 1, tool: 'grok', event: 'started', session: 'g', turn: 'p', at: now - 2 })
    write(directory, now - 1, { version: 1, tool: 'claude', event: 'started', session: 's', at: now - 1 })
    write(directory, now - 11 * 60_000, { version: 1, tool: 'gemini', event: 'started', session: '', at: now - 11 * 60_000 })
    monitor.sweep()
    expect(events.map(({ tool, event: kind }) => `${tool}:${kind}`)).toEqual(['grok:started', 'claude:started'])
    expect(notices).toEqual([])
    monitor.dispose()
  })

  it('creates the directory, turns records into notices in time order and deletes what it read', () => {
    const now = 10_000_000
    const { directory, notices, monitor } = setup(now)
    write(directory, now - 1_000, { version: 1, tool: 'claude', event: 'finished', session: 's', at: now - 1_000 })
    write(directory, now - 1_000 - LONG_TURN_MS, { version: 1, tool: 'claude', event: 'started', session: 's', at: now - 1_000 - LONG_TURN_MS })
    write(directory, now - 500, { version: 1, tool: 'gemini', event: 'failed', reason: 'auth', session: '', at: now - 500 })
    monitor.sweep()
    expect(notices.map(({ notice }) => notice)).toEqual([
      { tool: 'claude', event: 'finished' },
      { tool: 'gemini', event: 'failed', reason: 'auth' },
    ])
    expect(new Set(notices.map(({ key }) => key)).size).toBe(2)
    expect(fs.readdirSync(directory)).toEqual([])
    monitor.dispose()
  })

  it('drops stale, oversized and linked records without notifying', () => {
    const now = 50_000_000
    const { directory, notices, monitor } = setup(now)
    write(directory, now - 11 * 60_000, { version: 1, tool: 'claude', event: 'failed', reason: 'billing', session: '', at: now - 11 * 60_000 })
    const big = `${now}-1-aaaaaaaa.json`
    fs.writeFileSync(path.join(directory, big), JSON.stringify({ version: 1, tool: 'claude', event: 'failed', reason: 'busy', session: '', at: now, pad: 'x'.repeat(8192) }))
    const outside = path.join(temporaryDirectory(), 'outside.json')
    fs.writeFileSync(outside, JSON.stringify({ version: 1, tool: 'claude', event: 'failed', reason: 'model', session: '', at: now }))
    if (process.platform !== 'win32') fs.symlinkSync(outside, path.join(directory, `${now}-2-bbbbbbbb.json`))
    fs.writeFileSync(path.join(directory, 'notes.txt'), 'not ours')
    monitor.sweep()
    expect(notices).toEqual([])
    expect(fs.readdirSync(directory)).toEqual(['notes.txt'])
    expect(fs.existsSync(outside)).toBe(true)
    monitor.dispose()
  })

  it('leaves a fresh half-written file for the next sweep and cleans up an old one', () => {
    const now = 90_000_000
    const { directory, monitor } = setup(now)
    const fresh = write(directory, now, {}, 'tmp')
    const old = write(directory, now - 5 * 60_000, {}, 'tmp')
    const stale = new Date(now - 5 * 60_000)
    fs.utimesSync(path.join(directory, old), stale, stale)
    fs.utimesSync(path.join(directory, fresh), new Date(now), new Date(now))
    monitor.sweep()
    expect(fs.readdirSync(directory)).toEqual([fresh])
    monitor.dispose()
  })
})
