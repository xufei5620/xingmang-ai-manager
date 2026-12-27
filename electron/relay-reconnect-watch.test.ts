import { describe, expect, it, vi } from 'vitest'
import { createRelayReconnectWatch, maximumReconnectQuietMs, reconnectQuietMs } from './relay-reconnect-watch'

const url = 'https://xm.solov.cc/api/user/self'
const json = () => new Response('{}', { headers: { 'content-type': 'application/json' } })
const webPage = () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
const offline = () => { throw new TypeError('net::ERR_INTERNET_DISCONNECTED') }

function createFixture() {
  let time = 1_000
  let answer: () => Response = json
  const watch = createRelayReconnectWatch(() => time)
  const announced = vi.fn()
  watch.subscribe(announced)
  const send = watch.observe(async () => answer(), { abortMeansNoAnswer: true })
  return {
    watch, announced, send,
    pass: (milliseconds: number) => { time += milliseconds },
    async ask(next: () => Response, target = url, init?: RequestInit) {
      answer = next
      return send(target, init).catch(() => undefined)
    },
  }
}

describe('relay reconnect watch', () => {
  it('says nothing while everything works', async () => {
    const { ask, watch, announced } = createFixture()
    await ask(json)
    watch.reached('solov')
    expect(announced).not.toHaveBeenCalled()
  })

  it.each([
    ['no network', offline],
    ['the proxy program being closed', () => { throw new TypeError('net::ERR_PROXY_CONNECTION_FAILED') }],
    ['a sign-in page of the building network', webPage],
  ])('speaks up once after %s', async (_name, failure) => {
    const { ask, announced } = createFixture()
    await ask(failure)
    await ask(json)
    await ask(json)
    expect(announced.mock.calls).toEqual([['solov']])
  })

  it('takes any answer of the service as being connected, errors included', async () => {
    const { ask, announced } = createFixture()
    await ask(() => new Response('{"message":"balance"}', { status: 403, headers: { 'content-type': 'application/json' } }))
    await ask(json)
    expect(announced).not.toHaveBeenCalled()
  })

  it('counts an account request that ran out of time, but not a chat the customer stopped', async () => {
    const stopped = AbortSignal.abort()
    const aborted = () => { throw new DOMException('stopped', 'AbortError') }
    const account = createFixture()
    await account.ask(aborted, url, { signal: stopped })
    await account.ask(json)
    expect(account.announced).toHaveBeenCalledTimes(1)

    const { watch, announced } = createFixture()
    const chat = watch.observe(async () => aborted())
    await expect(chat(url, { signal: stopped })).rejects.toThrow()
    watch.reached('solov')
    expect(announced).not.toHaveBeenCalled()
  })

  it('leaves other addresses alone and keeps the two sites apart', async () => {
    const { ask, watch, announced } = createFixture()
    await ask(offline, 'https://registry.npmjs.org/left-pad')
    await ask(offline)
    watch.reached('solov-api')
    expect(announced).not.toHaveBeenCalled()
    await ask(json)
    expect(announced.mock.calls).toEqual([['solov']])
  })

  // 有一个接口一直连不上、别的都好好的：每次重读它又失败一次。隔的时间越来越长，不会每半分钟重读一遍。
  it('waits longer and longer when something keeps failing right after a re-read, and recovers afterwards', async () => {
    const { ask, pass, announced } = createFixture()
    for (let second = 0; second < 3_600; second += 5) {
      await ask(offline)
      await ask(json)
      pass(5_000)
    }
    expect(announced.mock.calls.length).toBeLessThanOrEqual(8)

    pass(maximumReconnectQuietMs)
    await ask(json)
    pass(maximumReconnectQuietMs)
    await ask(offline)
    await ask(json)
    const settled = announced.mock.calls.length
    pass(reconnectQuietMs)
    await ask(offline)
    await ask(json)
    expect(announced).toHaveBeenCalledTimes(settled + 1)
  })

  it('does not lose a second drop that came too soon after the first', async () => {
    const { ask, pass, announced } = createFixture()
    await ask(offline)
    await ask(json)
    await ask(offline)
    await ask(json)
    expect(announced).toHaveBeenCalledTimes(1)
    pass(reconnectQuietMs)
    await ask(json)
    expect(announced).toHaveBeenCalledTimes(2)
  })

  it('forgets an earlier drop once the pages were asked to read again anyway', async () => {
    const { ask, watch, announced } = createFixture()
    await ask(offline)
    watch.clear()
    await ask(json)
    expect(announced).not.toHaveBeenCalled()
  })
})
