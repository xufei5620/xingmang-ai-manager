import { describe, expect, it } from 'vitest'
import { createLatestRequest } from './latest-request'

describe('latest request', () => {
  it('only keeps the newest request current', () => {
    const latest = createLatestRequest()
    const first = latest.begin()
    const second = latest.begin()
    const captured = latest.capture()
    expect([first(), second(), captured()]).toEqual([false, true, true])
    latest.invalidate()
    expect([second(), captured()]).toEqual([false, false])
  })
})
