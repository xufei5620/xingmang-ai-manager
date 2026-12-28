import { describe, expect, it } from 'vitest'
import { environmentHasProxy, withRelayNoProxy } from './relay-no-proxy'
import { relayDirectHosts, relaySiteEndpointChoices, relaySites } from './relay-sites'

describe('environmentHasProxy', () => {
  it('sees a proxy in any spelling, and nothing else', () => {
    expect(environmentHasProxy({ https_proxy: 'http://127.0.0.1:7890' })).toBe(true)
    expect(environmentHasProxy({ ALL_PROXY: 'socks5://10.0.0.2:1080' })).toBe(true)
    expect(environmentHasProxy({ HTTPS_PROXY: ' ', NO_PROXY: 'localhost', PATH: '/usr/bin' })).toBe(false)
  })
})

describe('withRelayNoProxy', () => {
  it('lists every host a tool configuration can point at, on both sites and both lines', () => {
    const entries = withRelayNoProxy({}, 'linux').NO_PROXY?.split(',')
    for (const site of relaySites) {
      for (const endpoint of relaySiteEndpointChoices(site.id)) expect(entries).toContain(new URL(endpoint.origin).hostname)
    }
    expect(entries).toEqual(relayDirectHosts())
  })

  it('keeps what the customer listed in either spelling and leaves the proxy itself alone', () => {
    const env = { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost, corp.example', no_proxy: 'corp.example,.lan', PATH: '/usr/bin' }
    expect(withRelayNoProxy(env, 'darwin', ['relay.test'])).toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      PATH: '/usr/bin',
      NO_PROXY: 'localhost,corp.example,.lan,relay.test',
      no_proxy: 'localhost,corp.example,.lan,relay.test',
    })
    expect(env.NO_PROXY).toBe('localhost, corp.example')
  })

  it('leaves one spelling on Windows, where names ignore case', () => {
    expect(withRelayNoProxy({ No_Proxy: 'localhost' }, 'win32', ['relay.test'])).toEqual({ NO_PROXY: 'localhost,relay.test' })
  })

  it('does not repeat a host that is already there', () => {
    const once = withRelayNoProxy({}, 'linux')
    expect(withRelayNoProxy(once, 'linux')).toEqual(once)
  })
})
