import { afterEach, describe, expect, it, vi } from 'vitest'
import { markBackgroundWork } from '../../background-work'
import { createRendererActivityReporter, pageNeedsAccount, parseReleasedPage, rendererActivity, rendererBusy } from './useRendererRelease'

afterEach(() => { vi.unstubAllGlobals() })

describe('renderer activity reports', () => {
  afterEach(() => { vi.useRealTimers() })

  it('retries an unchanged first activity report and deduplicates it only after success', async () => {
    vi.useFakeTimers()
    const reportWindowActivity = vi.fn(async () => {}).mockRejectedValueOnce(new Error('not ready'))
    const reporter = createRendererActivityReporter({ reportWindowActivity })
    reporter.report()
    reporter.report()
    expect(reportWindowActivity).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(reportWindowActivity.mock.calls).toEqual([[{ busy: false }], [{ busy: false }]])
    reporter.report()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reportWindowActivity).toHaveBeenCalledTimes(2)
    reporter.dispose()
  })

  it('allows the same report on the next visibility change before the scheduled retry', async () => {
    vi.useFakeTimers()
    const reportWindowActivity = vi.fn(async () => {}).mockRejectedValueOnce(new Error('not ready'))
    const reporter = createRendererActivityReporter({ reportWindowActivity })
    reporter.report()
    await vi.advanceTimersByTimeAsync(0)
    reporter.report()
    expect(reportWindowActivity).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reportWindowActivity).toHaveBeenCalledTimes(2)
    reporter.dispose()
  })

  it('backs off while IPC is down, re-reads the current work, and resets the delay on success', async () => {
    vi.useFakeTimers()
    const offline = new Error('not ready')
    const reportWindowActivity = vi.fn(async () => {})
      .mockRejectedValueOnce(offline).mockRejectedValueOnce(offline)
      .mockResolvedValueOnce(undefined).mockRejectedValueOnce(offline)
    const reporter = createRendererActivityReporter({ reportWindowActivity })
    const chat = Symbol('chat')
    try {
      reporter.report()
      await vi.advanceTimersByTimeAsync(2_999)
      expect(reportWindowActivity).toHaveBeenCalledTimes(2)
      markBackgroundWork(chat, true, 'chat')
      await vi.advanceTimersByTimeAsync(1)
      expect(reportWindowActivity).toHaveBeenLastCalledWith({ busy: true, work: ['chat'] })
      markBackgroundWork(chat, false)
      reporter.report()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(reportWindowActivity).toHaveBeenCalledTimes(5)
      expect(reportWindowActivity).toHaveBeenLastCalledWith({ busy: false })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      reporter.dispose()
      markBackgroundWork(chat, false)
    }
  })

  it('ignores a late failure after a newer report, even when both snapshots have the same key', async () => {
    vi.useFakeTimers()
    let rejectFirst!: (error: Error) => void
    const reportWindowActivity = vi.fn(async () => {}).mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectFirst = reject }))
    const reporter = createRendererActivityReporter({ reportWindowActivity })
    const chat = Symbol('chat')
    reporter.report()
    markBackgroundWork(chat, true, 'chat')
    reporter.report()
    markBackgroundWork(chat, false)
    reporter.report()
    rejectFirst(new Error('old report failed'))
    await vi.advanceTimersByTimeAsync(60_000)
    reporter.report()
    expect(reportWindowActivity.mock.calls).toEqual([[{ busy: false }], [{ busy: true, work: ['chat'] }], [{ busy: false }]])
    reporter.dispose()
  })

  it.each(['pending', 'failed'] as const)('does not send another report after disposal of a %s request', async (phase) => {
    vi.useFakeTimers()
    const reportWindowActivity = vi.fn(async () => { throw new Error('not ready') })
    const reporter = createRendererActivityReporter({ reportWindowActivity })
    reporter.report()
    if (phase === 'failed') await vi.advanceTimersByTimeAsync(0)
    reporter.dispose()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reportWindowActivity).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('released page record', () => {
  it('reads back a page and its section', () => {
    expect(parseReleasedPage(JSON.stringify({ page: 'settings', section: 'about' }))).toEqual({ page: 'settings', section: 'about' })
    expect(parseReleasedPage(JSON.stringify({ page: 'chat' }))).toEqual({ page: 'chat' })
  })

  it('treats anything unexpected as no record', () => {
    expect(parseReleasedPage(null)).toBeNull()
    expect(parseReleasedPage('{oops')).toBeNull()
    expect(parseReleasedPage(JSON.stringify(['settings']))).toBeNull()
    expect(parseReleasedPage(JSON.stringify({ page: 'nowhere' }))).toBeNull()
    // The canvas opens its own window; restoring it would pop that window open.
    expect(parseReleasedPage(JSON.stringify({ page: 'canvas' }))).toBeNull()
  })

  it('drops a section that is not a short string', () => {
    expect(parseReleasedPage(JSON.stringify({ page: 'account', section: 7 }))).toEqual({ page: 'account' })
    expect(parseReleasedPage(JSON.stringify({ page: 'account', section: 'x'.repeat(65) }))).toEqual({ page: 'account' })
  })

  it('knows which pages need a signed-in account', () => {
    expect(pageNeedsAccount('chat')).toBe(true)
    expect(pageNeedsAccount('video')).toBe(true)
    expect(pageNeedsAccount('account')).toBe(true)
    expect(pageNeedsAccount('settings')).toBe(false)
  })
})

describe('renderer busy', () => {
  it('counts registered work and open modal dialogs', () => {
    let dialog: object | null = null
    vi.stubGlobal('document', { querySelector: (selector: string) => selector === 'dialog[open]' ? dialog : null })
    expect(rendererBusy()).toBe(false)
    dialog = {}
    expect(rendererBusy()).toBe(true)
    dialog = null
    const token = Symbol('install')
    markBackgroundWork(token, true)
    expect(rendererBusy()).toBe(true)
    markBackgroundWork(token, false)
    expect(rendererBusy()).toBe(false)
  })

  it('reports the named work beside the busy flag and leaves it out when there is none', () => {
    vi.stubGlobal('document', { querySelector: () => null })
    expect(rendererActivity()).toEqual({ busy: false })
    const compose = Symbol('video-compose')
    markBackgroundWork(compose, true, 'video-compose')
    expect(rendererActivity()).toEqual({ busy: true, work: ['video-compose'] })
    markBackgroundWork(compose, false)
    expect(rendererActivity()).toEqual({ busy: false })
  })
})
