import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { providerBaseUrls, providerIds } from './catalog'
import { relayProviderBaseUrls, relaySites, requireRelaySite, type RelaySite } from './relay-sites'
import { requireXmSiteRuntimeDefinition } from './site-runtime'
import { createActiveIdentityReader, type AccountIdentitySource } from './active-identity'

function withPatch(id: string, patch: Partial<RelaySite>, check: () => void): void {
  const site = requireRelaySite(id)
  const original = { ...site }
  try {
    Object.assign(site, patch)
    check()
  } finally {
    Object.assign(site, original)
  }
}

function client(): AccountIdentitySource {
  return { getSessionState: () => ({ authenticated: false, account: null }), getSessionRevision: () => 0 }
}

describe('xm-only site runtime', () => {
  it('resolves solov into the canonical xm realm without mutating the persisted id', () => {
    const selected = requireRelaySite('solov')
    const definition = requireXmSiteRuntimeDefinition('solov')
    assert.equal(selected.id, 'solov')
    assert.deepEqual(definition, {
      siteId: 'solov', realmId: 'xm-account', backend: 'new-api',
      accountOrigin: 'https://xm.solov.cc', aiBaseUrl: 'https://xm.solov.cc', providerBaseUrls,
    })
  })

  it('copies and freezes routing metadata without freezing the existing registry', () => {
    const definition = requireXmSiteRuntimeDefinition('solov')
    assert.ok(Object.isFrozen(definition))
    assert.ok(Object.isFrozen(definition.providerBaseUrls))
    assert.notEqual(definition.providerBaseUrls, providerBaseUrls)
    assert.equal(requireRelaySite('solov').providerBaseUrls, providerBaseUrls)
    assert.equal(Reflect.defineProperty(definition.providerBaseUrls, 'claude', { value: 'https://other.example.invalid' }), false)
    assert.equal(definition.aiBaseUrl, 'https://xm.solov.cc')
  })

  it('keeps the same site and realm while binding all runtime calls to the selected transport', () => {
    const definition = requireXmSiteRuntimeDefinition('solov', 'direct')
    assert.equal(definition.siteId, 'solov')
    assert.equal(definition.realmId, 'xm-account')
    assert.equal(definition.backend, 'new-api')
    assert.equal(definition.accountOrigin, 'https://xm-direct.solov.cc')
    assert.equal(definition.aiBaseUrl, definition.accountOrigin)
    assert.deepEqual(definition.providerBaseUrls, relayProviderBaseUrls('solov', 'direct'))
    assert.equal(requireRelaySite('solov').accountBaseUrl, 'https://xm.solov.cc')
  })

  // 'sub2api' joins this list in D-10: an account boundary takes a live site
  // id only, so the retired alias must be rejected here rather than quietly
  // canonicalized the way resolveRelaySite does for settings recovery.
  for (const value of [undefined, null, '', ' solov', 'solov ', 'SOLOV', 'api.solov.cc', 'sub2api', 1, {}, ['solov']]) {
    it(`does not default an invalid explicit selection: ${JSON.stringify(value)}`, () => {
      assert.throws(() => requireXmSiteRuntimeDefinition(value), /未知中转站点/)
    })
  }

  it('keeps future sites disabled even when they are present in the relay registry', () => {
    const mutable = relaySites as unknown as RelaySite[]
    const extra = { ...requireRelaySite('solov'), id: 'solov-api' }
    mutable.push(extra)
    try { assert.throws(() => requireXmSiteRuntimeDefinition('solov-api'), /未知中转站点/) } finally { mutable.pop() }
  })

  for (const value of [undefined, '', ' http://xm.solov.cc', 'http://xm.solov.cc', 'https://user:secret@xm.solov.cc', 'https://xm.solov.cc/api', 'https://xm.solov.cc?token=fixture', 'https://xm.solov.cc#fragment', 'not-a-url']) {
    it(`rejects a malformed account origin: ${JSON.stringify(value)}`, () => {
      withPatch('solov', { accountBaseUrl: value }, () => {
        assert.throws(() => requireXmSiteRuntimeDefinition('solov'), /地址配置无效/)
      })
    })
  }

  for (const provider of providerIds) {
    it(`rejects a different account/AI origin for ${provider}`, () => {
      withPatch('solov', { providerBaseUrls: { ...providerBaseUrls, [provider]: 'https://other.example.invalid' } }, () => {
        assert.throws(() => requireXmSiteRuntimeDefinition('solov'), /路由配置不一致/)
      })
    })
  }

  it('requires a bare origin for the shared chat and media endpoint', () => {
    withPatch('solov', { providerBaseUrls: { ...providerBaseUrls, claude: 'https://xm.solov.cc/v1' } }, () => {
      assert.throws(() => requireXmSiteRuntimeDefinition('solov'), /地址配置无效/)
    })
  })

  it('builds an identity reader without freezing or consulting its account service', () => {
    let reads = 0
    const account = {
      ...client(),
      getSessionState() {
        reads += 1
        return { authenticated: false, account: null }
      },
    }
    const identities = createActiveIdentityReader(requireXmSiteRuntimeDefinition('solov'), account)
    assert.equal(reads, 0)
    assert.ok(!Object.isFrozen(account))
    assert.equal(identities.read(), null)
    assert.equal(reads, 1)
  })

  it('cannot read an identity without a session revision method', () => {
    let reads = 0
    const bad = {
      getSessionState() {
        reads += 1
        return { authenticated: false, account: null }
      },
    } as unknown as AccountIdentitySource
    const identities = createActiveIdentityReader(requireXmSiteRuntimeDefinition('solov'), bad)
    assert.throws(() => identities.read(), { name: 'TypeError', message: /getSessionRevision/ })
    assert.equal(reads, 0)
  })
})
