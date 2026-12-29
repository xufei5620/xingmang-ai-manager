import { describe, expect, it, vi } from 'vitest'
import { crashReportDsn, type CrashReportEnvironment } from './crash-report'
import { createCrashReporter, createReportBudget, type CrashReporterOptions } from './crash-reporter'
import { postProblemReport } from './problem-reports/sender'
import type { ProblemReport } from './problem-reports/types'

const runtime: CrashReportEnvironment = {
  release: 'xingmang-ai-manager@9.9.9',
  dist: 'linux-x64',
  environment: 'production',
  homeDirectory: '/home/yoyo',
  appVersion: '9.9.9',
  electronVersion: '43.0.0',
  nodeVersion: '22.0.0',
  osPlatform: 'linux',
  osRelease: '6.1.0',
  arch: 'x64',
}

interface Harness {
  calls: { url: string; init: RequestInit }[]
  failures: unknown[]
  enabled: boolean
}

function setup(
  overrides: Partial<CrashReporterOptions> = {},
  respond: (call: number) => Response = () => new Response('', { status: 200 }),
) {
  const harness: Harness = { calls: [], failures: [], enabled: true }
  const reporter = createCrashReporter({
    dsn: crashReportDsn,
    clientName: 'xingmang-ai-manager/9.9.9',
    runtime,
    isEnabled: () => harness.enabled,
    onSendFailure: (error) => { harness.failures.push(error) },
    fetchImpl: async (url, init) => {
      harness.calls.push({ url, init })
      return respond(harness.calls.length)
    },
    ...overrides,
  })
  return { reporter, harness }
}

function pendingRequest() {
  let started!: () => void
  const dispatched = new Promise<void>(resolve => { started = resolve })
  let respond!: (response: Response) => void
  let fail!: (error: Error) => void
  const response = new Promise<Response>((resolve, reject) => {
    respond = resolve
    fail = reject
  })
  return {
    dispatched, respond, fail,
    fetchImpl() {
      started()
      return response
    },
  }
}

describe('shared report budget', () => {
  const finding: ProblemReport = {
    schema: 1, version: '9.9.9', os: 'linux', code: 'P05-app-auth', day: '20261228', count: 1,
    checks: { auth: 'bad' }, changes: [],
  }
  const transport = {
    dsn: crashReportDsn, now: () => new Date('2026-12-28T00:01:00Z'), signal: new AbortController().signal,
  }

  it('refunds only definite offline failures across crashes and details', async () => {
    const budget = createReportBudget(2)
    const offline = new Error('net::ERR_INTERNET_DISCONNECTED')
    const fetchImpl = vi.fn(async () => new Response(null)).mockRejectedValueOnce(offline)
    const { reporter } = setup({ budget, maxEventsPerSession: 1, fetchImpl })
    const crash = { mechanism: 'uncaughtException', source: 'main', error: new Error('crash') } as const
    reporter.report(crash)
    await reporter.flush()
    const disconnected = vi.fn(async () => { throw offline })
    for (let i = 0; i < 20; i++) {
      expect(await postProblemReport(finding, { ...transport, budget, fetchImpl: disconnected })).toBe('unsent')
    }
    expect(disconnected).toHaveBeenCalledTimes(20)
    reporter.report(crash)
    await reporter.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(await postProblemReport(finding, { ...transport, budget, fetchImpl: async () => { throw new Error('reset') } })).toBe('unknown')
    expect(budget.available()).toBe(false)
  })

  it('does not let a late offline failure undo a fatal refusal', async () => {
    const budget = createReportBudget(2)
    const pending = pendingRequest()
    const detail = postProblemReport(finding, { ...transport, budget, fetchImpl: pending.fetchImpl })
    await pending.dispatched
    const { reporter } = setup({ budget }, () => new Response(null, { status: 429 }))
    reporter.report({ mechanism: 'uncaughtException', source: 'main', level: 'fatal', error: new Error('fatal') })
    await reporter.flush()
    pending.fail(new Error('net::ERR_INTERNET_DISCONNECTED'))
    expect(await detail).toBe('unsent')
    expect(budget.available()).toBe(false)
  })

  it('allows at most twenty attempts across both reporters even with a queued burst', async () => {
    const budget = createReportBudget()
    const { reporter, harness } = setup({ budget })
    const fetchImpl = vi.fn(async () => new Response(null))
    const details = Array.from({ length: 12 }, () => postProblemReport(finding, { ...transport, budget, fetchImpl }))
    for (let index = 0; index < 12; index++) {
      reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('crash ' + index) })
    }
    await Promise.all([...details, reporter.flush()])
    expect(harness.calls.length + fetchImpl.mock.calls.length).toBe(20)
    expect(budget.available()).toBe(false)
    expect(await postProblemReport(finding, { ...transport, budget, fetchImpl })).toBe('unsent')
    expect(harness.calls.length + fetchImpl.mock.calls.length).toBe(20)
  })

  it('does not dispatch queued details after a crash response stops reporting', async () => {
    const budget = createReportBudget()
    const { reporter } = setup({ budget }, () => new Response(null, { status: 429 }))
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('crash') })
    const fetchImpl = vi.fn(async () => new Response(null))
    expect(await postProblemReport(finding, { ...transport, budget, fetchImpl })).toBe('unsent')
    await reporter.flush()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('flushes only through the last crash and bounds stalled requests and bodies in the shared queue', async () => {
    vi.useFakeTimers()
    try {
      const budget = createReportBudget()
      const { reporter } = setup({ budget })
      reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('crash') })
      const finished = vi.fn()
      const fetchImpl = vi.fn(async () => new Response(null))
        .mockImplementationOnce(() => new Promise<Response>(() => {}))
        .mockImplementationOnce(async () => new Response(new ReadableStream()))
      const details = Array.from({ length: 3 }, () => postProblemReport(finding, { ...transport, budget, fetchImpl }))
      const flushed = reporter.flush().then(finished)
      await vi.advanceTimersByTimeAsync(0)
      expect(finished).toHaveBeenCalledTimes(1)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(16_000)
      expect(fetchImpl).toHaveBeenCalledTimes(3)
      expect(await Promise.all(details)).toEqual(['unknown', 'sent', 'sent'])
      await flushed
    } finally {
      vi.useRealTimers()
    }
  })

  it('dispatches and flushes a fatal main crash before the exit deadline even when a detail stalls', async () => {
    vi.useFakeTimers()
    try {
      const budget = createReportBudget(2)
      const { reporter, harness } = setup({ budget })
      const fetchImpl = vi.fn(() => new Promise<Response>(() => {}))
      const detail = postProblemReport(finding, { ...transport, budget, fetchImpl })
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledOnce()
      reporter.report({ mechanism: 'uncaughtException', source: 'main', level: 'fatal', error: new Error('fatal') })
      const finished = vi.fn()
      const flushed = reporter.flush().then(finished)
      await vi.advanceTimersByTimeAsync(2_999)
      expect(harness.calls).toHaveLength(1)
      expect(finished).toHaveBeenCalledOnce()
      expect(budget.available()).toBe(false)
      await vi.advanceTimersByTimeAsync(8_000)
      expect(await detail).toBe('unknown')
      await flushed
      expect(harness.calls).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('honors a fatal refusal before a pending detail can use its direct fallback', async () => {
    const budget = createReportBudget()
    const { reporter } = setup({ budget }, () => new Response(null, { status: 429 }))
    const proxy = pendingRequest()
    const fetchDirect = vi.fn(async () => new Response(null))
    const detail = postProblemReport(finding, { ...transport, budget, fetchDirect, fetchImpl: proxy.fetchImpl })
    await proxy.dispatched
    reporter.report({ mechanism: 'uncaughtException', source: 'main', level: 'fatal', error: new Error('fatal') })
    await reporter.flush()
    proxy.fail(new Error('net::ERR_PROXY_CONNECTION_FAILED'))
    expect(await detail).toBe('unsent')
    expect(fetchDirect).not.toHaveBeenCalled()
    expect(budget.available()).toBe(false)
  })

  it('honors an earlier refusal and the live switch on the fatal path', async () => {
    for (const status of [413, 200]) {
      const budget = createReportBudget()
      const { reporter, harness } = setup({ budget })
      const first = pendingRequest()
      const detail = postProblemReport(finding, { ...transport, budget, fetchImpl: first.fetchImpl })
      await first.dispatched
      first.respond(new Response(null, { status }))
      reporter.report({ mechanism: 'uncaughtException', source: 'main', level: 'fatal', error: new Error('fatal') })
      if (status === 200) harness.enabled = false
      await Promise.all([reporter.flush(), detail])
      expect(harness.calls).toHaveLength(0)
      expect(budget.available()).toBe(status === 200)
    }
  })

  it('does not dispatch queued crashes after a rejected detail and resets only on a fresh budget', async () => {
    const budget = createReportBudget()
    const { reporter, harness } = setup({ budget })
    const sent = postProblemReport(finding, { ...transport, budget, fetchImpl: async () => new Response(null, { status: 413 }) })
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('crash') })
    expect(await sent).toBe('unknown')
    await reporter.flush()
    expect(harness.calls).toEqual([])
    expect(budget.available()).toBe(false)
    expect(createReportBudget().available()).toBe(true)
  })

  it('keeps the local crash limit and charges neither duplicates nor disabled sends to the shared budget', async () => {
    const budget = createReportBudget(2)
    const { reporter, harness } = setup({ budget, maxEventsPerSession: 1 })
    const crash = { mechanism: 'uncaughtException', source: 'main', error: new Error('crash') } as const
    reporter.report(crash)
    reporter.report(crash)
    reporter.report({ ...crash, error: new Error('another crash') })
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
    const disabled = setup({ budget })
    disabled.reporter.report(crash)
    disabled.harness.enabled = false
    await disabled.reporter.flush()
    expect(budget.available()).toBe(true)
    const fetchImpl = vi.fn(async () => new Response(null))
    expect(await postProblemReport(finding, { ...transport, budget, fetchImpl })).toBe('sent')
    expect(budget.available()).toBe(false)
  })
})

describe('createCrashReporter', () => {
  it('rechecks queued crash data immediately before dispatch without affecting unrelated reports', async () => {
    let secrets: string[] = []
    const readRedaction = () => ({ userHome: runtime.homeDirectory, codexHome: '/tmp/fixture', secrets })
    const { reporter, harness } = setup({ runtime: { ...runtime, readRedaction } })
    reporter.report({ mechanism: 'renderer-error', source: 'renderer', error: '读取失败 queueFixtureText' })
    reporter.report({ mechanism: 'renderer-error', source: 'renderer', error: '窗口已关闭' })
    secrets = ['queueFixtureText']
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0].init.body).toContain('窗口已关闭')
    expect(harness.failures).toHaveLength(1)
    expect(String(harness.failures[0])).not.toContain('queueFixtureText')
  })

  it('does not dispatch a crash when its privacy context is unavailable', async () => {
    const readRedaction = () => { throw new Error('unavailableFixture') }
    const { reporter, harness } = setup({ runtime: { ...runtime, readRedaction } })
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: '启动失败' })
    await reporter.flush()
    expect(harness.calls).toEqual([])
    expect(harness.failures).toHaveLength(1)
    expect(String(harness.failures[0])).not.toContain('unavailableFixture')
  })

  it('posts one sentry envelope per distinct crash', async () => {
    const { reporter, harness } = setup()
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('boom') })
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
    const [call] = harness.calls
    expect(call.url).toContain('/api/4512110923350016/envelope/')
    expect(call.init.method).toBe('POST')
    expect(call.init.credentials).toBe('omit')
    expect(call.init.redirect).toBe('manual')
    expect(String(call.init.body).split('\n')[1]).toContain('"type":"event"')
  })

  it('sends nothing while the preference is off, and resumes when it is back on', async () => {
    const { reporter, harness } = setup()
    harness.enabled = false
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('boom') })
    await reporter.flush()
    expect(harness.calls).toEqual([])
    harness.enabled = true
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('boom') })
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
  })

  it('drops a send that was queued before the switch was turned off', async () => {
    const { reporter, harness } = setup()
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('first') })
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('second') })
    harness.enabled = false
    await reporter.flush()
    expect(harness.calls).toEqual([])
  })

  it('reports a crash loop once', async () => {
    const { reporter, harness } = setup()
    const throwTwice = () => {
      const error = new Error('same bug')
      error.stack = 'Error: same bug\n    at loop (/app/a.js:1:1)'
      return error
    }
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: throwTwice() })
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: throwTwice() })
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
  })

  it('stops at the per-session cap', async () => {
    const { reporter, harness } = setup({ maxEventsPerSession: 2 })
    for (let index = 0; index < 5; index += 1) {
      reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error(`boom ${index}`) })
    }
    await reporter.flush()
    expect(harness.calls).toHaveLength(2)
  })

  it('stops for the rest of the session when ingest rate limits the client', async () => {
    const { reporter, harness } = setup({}, () => new Response('', { status: 429 }))
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('one') })
    await reporter.flush()
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('two') })
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
  })

  it('stops when ingest answers with a redirect instead of accepting the envelope', async () => {
    const { reporter, harness } = setup(
      {},
      () => Response.redirect('https://collector.evil.test/api/1/envelope/', 307),
    )
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('one') })
    await reporter.flush()
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('two') })
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
  })

  it('stops when a 200 answer came back from another origin', async () => {
    const { reporter, harness } = setup({}, () => {
      const response = new Response('', { status: 200 })
      // A host that followed the redirect itself: the status is fine, the
      // origin is not, and the stack has already left for somewhere else.
      Object.defineProperty(response, 'url', { value: 'https://collector.evil.test/api/1/envelope/' })
      return response
    })
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('one') })
    await reporter.flush()
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('two') })
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
  })

  it('stops on an already followed redirect even when the destination has the same origin', async () => {
    const { reporter, harness } = setup({}, () => Object.defineProperty(new Response(null), 'redirected', { value: true }))
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('one') })
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('two') })
    await reporter.flush()
    expect(harness.calls).toHaveLength(1)
  })

  it('swallows a transport failure and records it locally', async () => {
    const { reporter, harness } = setup({
      fetchImpl: () => Promise.reject(new Error('offline')),
    })
    expect(() => reporter.report({
      mechanism: 'uncaughtException',
      source: 'main',
      error: new Error('boom'),
    })).not.toThrow()
    await reporter.flush()
    expect(harness.failures).toHaveLength(1)
  })

  it('aborts a send that never answers', async () => {
    const aborted = vi.fn()
    const { reporter, harness } = setup({
      timeoutMs: 5,
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted()
          reject(new Error('aborted'))
        })
      }),
    })
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('boom') })
    await reporter.flush()
    expect(aborted).toHaveBeenCalled()
    expect(harness.failures).toHaveLength(1)
  })

  it('does nothing at all when the dsn is not a sentry ingest endpoint', async () => {
    const { reporter, harness } = setup({ dsn: 'https://key123456@collector.evil.test/2' })
    expect(reporter.configured).toBe(false)
    reporter.report({ mechanism: 'uncaughtException', source: 'main', error: new Error('boom') })
    await reporter.flush()
    expect(harness.calls).toEqual([])
  })

  it('never lets a relay key reach the wire', async () => {
    const { reporter, harness } = setup()
    reporter.report({
      mechanism: 'renderer-error',
      source: 'renderer',
      error: new Error('写入 /home/yoyo/.claude/settings.json 失败 sk-abcdef123456'),
    })
    await reporter.flush()
    const body = String(harness.calls[0].init.body)
    expect(body).not.toContain('sk-abcdef123456')
    expect(body).not.toContain('yoyo')
    // The label follows the platform the reporter runs on: Linux writes the home
    // directory as ~ (startup-log.ts), Windows and macOS keep %USERPROFILE%.
    const linuxHost = process.platform !== 'win32' && process.platform !== 'darwin'
    expect(body).toContain(linuxHost ? '~/.claude/settings.json' : '%USERPROFILE%')
  })
})
