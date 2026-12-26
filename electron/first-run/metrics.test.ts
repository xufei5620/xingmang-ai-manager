import { describe, expect, it } from 'vitest'
import { createFirstRunMetrics } from './metrics'

describe('first run metrics', () => {
  it('measures system time without the time the customer spent typing', () => {
    let time = 0
    const logged: Array<[string, Record<string, number>]> = []
    const metrics = createFirstRunMetrics({ now: () => time, log: (event, _message, detail) => logged.push([event, detail]) })
    metrics.mark('home_input_ready')
    expect(logged).toEqual([])
    metrics.begin()
    time = 200; metrics.mark('home_input_ready')
    time = 5_000; metrics.mark('default_tool_ready')
    time = 9_000; metrics.mark('first_send_clicked')
    time = 11_000; metrics.mark('first_reply_completed'); metrics.mark('first_reply_completed')
    expect(logged.map(([event]) => event)).toEqual([
      'first_run.login_succeeded', 'first_run.home_input_ready', 'first_run.default_tool_ready', 'first_run.first_send_clicked', 'first_run.first_reply_completed',
    ])
    expect(logged.at(-1)?.[1]).toEqual({ elapsedMs: 11_000, systemMs: 2_200 })
  })
})
