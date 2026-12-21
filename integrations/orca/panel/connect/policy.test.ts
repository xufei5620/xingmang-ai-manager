import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { relayProviderBaseUrls } from '../../../../electron/relay-sites'
import { account, fixture } from './fixtures.test-support'
import { borrowableConfig, cliSource, connectIdentity, targetMatches } from './policy'

describe('Orca scope and configuration policy', () => {
  it('accepts legacy site metadata but rejects conflicting realm IDs', () => {
    const { account: profile } = account()
    expect(connectIdentity({ account: profile, authenticated: true })?.site).toBe('solov')
    expect(connectIdentity({ account: profile, authenticated: true, realmId: 'api-account' })?.site).toBe('solov-api')
    expect(connectIdentity({ ...account(), realmId: 'api-account' })).toBeNull()
    expect(connectIdentity(account('solov', 0))).toBeNull()
    expect(connectIdentity({ authenticated: false, account: null })).toBeNull()
  })

  it('uses the tool route while the management route differs and a preference is pending restart', () => {
    const { config, settings } = fixture()
    expect(targetMatches({ ...settings, relayEndpointIds: { solov: 'primary' },
      relayRouteLines: { solov: { line: 'primary', settled: true }, 'solov-api': { line: 'primary', settled: true } },
      relayToolRouteLines: { solov: { line: 'direct', settled: true } } }, 'solov', 'codex', config.providers.codex)).toBe(true)
  })

  it('allows only the untouched installer configuration when Grok already has a file', () => {
    const { config, settings } = fixture()
    config.providers.grok.exists = true
    expect(cliSource(config, settings, 'solov', 'grok')).toBe('preserve')
    config.providers.grok.grokInstallerOnly = true
    expect(cliSource(config, settings, 'solov', 'grok')).toBe('empty')
    config.providers.grok.grokLoginMode = 'oidc'
    expect(cliSource(config, settings, 'solov', 'grok')).toBe('preserve')
  })

  it('never borrows or replaces a user-chosen profile with random models and ownership records', () => {
    const { config, settings, owned } = fixture()
    fc.assert(fc.property(fc.constantFrom('codex' as const, 'claude' as const, 'grok' as const), fc.string(), fc.boolean(),
      fc.constantFrom('changed' as const, 'unknown' as const, 'manual' as const), (id, model, matched, source) => {
        owned(id, { model, configurationOwnership: source, configurationAccountMatched: matched })
        expect(cliSource(config, settings, 'solov', id)).toBe('preserve')
        expect(borrowableConfig(config, settings, 'solov').providers[id].hasApiKey).toBe(false)
        expect(config.providers[id].hasApiKey).toBe(true)
        expect(config.providers[id].model).toBe(model)
      }))
  })

  it('rejects a foreign account address even when the summary flags say it is a relay', () => {
    const { config, settings, owned } = fixture()
    owned('codex', { actualBaseUrl: relayProviderBaseUrls('solov-api', 'primary').codex })
    expect(cliSource(config, settings, 'solov', 'codex')).toBe('preserve')
    expect(borrowableConfig(config, settings, 'solov').providers.codex.hasApiKey).toBe(false)
  })
})
