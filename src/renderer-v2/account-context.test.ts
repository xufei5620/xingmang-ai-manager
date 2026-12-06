import { describe, expect, it } from 'vitest'
import { accountKeyQuota, accountOrigin, accountScope, accountSiteId, featureSiteId, sessionRestoreRetrying, sessionRestoring, sessionScope, signedInSiteId, siteIdForOrigin, visibleAccountTab } from './account-context'

describe('renderer account ownership', () => {
  it('retains Sub2API fractional dollar limits and never rounds a limited key to unlimited', () => {
    expect(accountKeyQuota(0.25, 1, 'solov-api', false)).toBe(0.25)
    expect(accountKeyQuota(0.25, 500_000, 'solov', false)).toBe(125_000)
    expect(accountKeyQuota(0, 1, 'solov-api', true)).toBe(0)
    expect(() => accountKeyQuota(0, 1, 'solov-api', false)).toThrow('大于 0')
    expect(() => accountKeyQuota(0.0000001, 500_000, 'solov', false)).toThrow('范围')
  })
  it('separates the same user id across platforms and retains legacy sessions in NewAPI', () => {
    const account = { userId: 7 } as Parameters<typeof accountScope>[0]['account']
    expect(accountScope({ account })).toBe('xm-account:7')
    expect(accountScope({ siteId: 'solov-api', account })).toBe('api-account:7')
    expect(accountSiteId({ realmId: 'api-account' })).toBe('solov-api')
    expect(accountOrigin({ siteId: 'solov-api' })).toBe('https://api.solov.cc')
  })
  it('maps only the two exact account origins back to a site and leaves anything else unmapped', () => {
    expect(siteIdForOrigin('https://xm.solov.cc')).toBe('solov')
    expect(siteIdForOrigin('https://api.solov.cc')).toBe('solov-api')
    expect(siteIdForOrigin(accountOrigin({ siteId: 'solov-api' }))).toBe('solov-api')
    for (const origin of ['https://api.solov.cc/', 'http://api.solov.cc', 'https://api.solov.cc.evil.com', 'https://xm.solov.cc:443', ''])
      expect(siteIdForOrigin(origin)).toBeNull()
  })
  it('hides unsupported Sub2API panels even before a capability is provided', () => {
    const session = { siteId: 'solov-api' as const }
    expect(visibleAccountTab('overview', session)).toBe(true)
    for (const tab of ['dashboard', 'usage', 'tasks', 'recharge', 'orders', 'invite', 'devices']) expect(visibleAccountTab(tab, session)).toBe(false)
    expect(visibleAccountTab('keys', { ...session, capabilities: { supportsKeyManagement: true } as Parameters<typeof visibleAccountTab>[1]['capabilities'] })).toBe(true)
    expect(visibleAccountTab('devices', {})).toBe(true)
  })
  it('shows the addresses for other apps wherever key management is', () => {
    const capabilities = (supportsKeyManagement: boolean) => ({ supportsKeyManagement } as Parameters<typeof visibleAccountTab>[1]['capabilities'])
    expect(visibleAccountTab('other-apps', {})).toBe(true)
    expect(visibleAccountTab('other-apps', { siteId: 'solov-api', capabilities: capabilities(true) })).toBe(true)
    expect(visibleAccountTab('other-apps', { siteId: 'solov', capabilities: capabilities(false) })).toBe(false)
  })
  it('does not infer tasks or trends from usage support', () => {
    const session = { siteId: 'solov-api' as const, capabilities: { supportsUsage: true, supportsDashboard: true, supportsTasks: false } as Parameters<typeof visibleAccountTab>[1]['capabilities'] }
    expect(visibleAccountTab('usage', session)).toBe(true)
    expect(visibleAccountTab('dashboard', session)).toBe(true)
    expect(visibleAccountTab('tasks', session)).toBe(false)
  })
  it('offers the merged usage tab when only the dashboard or only the call details exist', () => {
    type Capabilities = Parameters<typeof visibleAccountTab>[1]['capabilities']
    expect(visibleAccountTab('usage', { siteId: 'solov-api', capabilities: { supportsUsage: false, supportsDashboard: true } as Capabilities })).toBe(true)
    expect(visibleAccountTab('usage', { siteId: 'solov-api', capabilities: { supportsUsage: true, supportsDashboard: false } as Capabilities })).toBe(true)
    expect(visibleAccountTab('usage', { siteId: 'solov-api', capabilities: { supportsUsage: false, supportsDashboard: false } as Capabilities })).toBe(false)
  })
  it('gives every account the security tab and the landings that live on always-present tabs', () => {
    const session = { siteId: 'solov-api' as const }
    for (const value of ['security', 'switch-account', 'edit-profile', 'change-password', 'remember-password']) expect(visibleAccountTab(value, session), value).toBe(true)
    expect(visibleAccountTab('wallet', session)).toBe(false)
  })
})

describe('renderer account scope while the startup restore is still running', () => {
  const restored = { authenticated: true, siteId: 'solov-api' as const, account: { userId: 42, username: 'fixture', group: null, role: null, quota: null, usedQuota: null } }

  it('scopes a restoring session to the account being restored, so a successful restore keeps the same scope', () => {
    const restoring = { authenticated: false, account: null, siteId: 'solov' as const, restoring: { account: { siteId: 'solov-api' as const, userId: 42 } } }
    expect(sessionRestoring(restoring)).toBe(true)
    expect(sessionScope(restoring)).toBe('api-account:42')
    expect(sessionScope(restored)).toBe(sessionScope(restoring))
  })

  it('falls back to the guest scope while the account being restored is not known yet', () => {
    const unknown = { authenticated: false, account: null, restoring: { account: null } }
    expect(sessionRestoring(unknown)).toBe(true)
    expect(sessionScope(unknown)).toBe('xm-account:guest')
  })

  it('keeps an unreachable login in the same scope while it waits for a retry', () => {
    const retrying = { authenticated: false, account: null, restoring: { account: { siteId: 'solov-api' as const, userId: 42 }, retrying: true } }
    expect(sessionRestoring(retrying)).toBe(true)
    expect(sessionRestoreRetrying(retrying)).toBe(true)
    expect(sessionScope(retrying)).toBe(sessionScope(restored))
    expect(sessionRestoreRetrying({ authenticated: false, restoring: { account: null } })).toBe(false)
    expect(sessionRestoreRetrying({ ...restored, restoring: { account: null, retrying: true } })).toBe(false)
  })

  // 检查页「星芒 AI 网络」给不给「去处理」看这个（第四十三批 B）：线路被切断时开机恢复多半联不上，
  // 那时登录还在，得按正在恢复的账号算；会话自己的 siteId 这时还是默认那个站。
  it('names the site of the account that is signed in or still being restored, and none for a guest', () => {
    expect(signedInSiteId(restored)).toBe('solov-api')
    expect(signedInSiteId({ ...restored, siteId: 'solov' })).toBe('solov')
    expect(signedInSiteId({ authenticated: true })).toBe('solov')
    expect(signedInSiteId({ authenticated: false, siteId: 'solov', restoring: { account: { siteId: 'solov-api', userId: 42 }, retrying: true } })).toBe('solov-api')
    expect(signedInSiteId({ authenticated: false, siteId: 'solov', restoring: { account: { siteId: 'solov', userId: 42 } } })).toBe('solov')
    expect(signedInSiteId({ authenticated: false, siteId: 'solov', restoring: { account: null } })).toBeNull()
    expect(signedInSiteId({ authenticated: false, siteId: 'solov' })).toBeNull()
  })

  // 历史站那套没登录时引导里不该给「生成图片和视频」（0.2.27 外部审查核实第 1 条）：访客按这套包认的那种账号算，
  // 登着或正在恢复的照旧按账号算。
  it('judges account-only features by the package account for a guest and by the account otherwise', () => {
    expect(featureSiteId({ authenticated: false, siteId: 'solov' }, 'solov-api')).toBe('solov-api')
    expect(featureSiteId({ authenticated: false }, 'solov')).toBe('solov')
    expect(featureSiteId({ authenticated: false, siteId: 'solov', restoring: { account: null } }, 'solov-api')).toBe('solov-api')
    expect(featureSiteId(restored, 'solov')).toBe('solov-api')
    expect(featureSiteId({ authenticated: true, siteId: 'solov' }, 'solov-api')).toBe('solov')
    expect(featureSiteId({ authenticated: false, siteId: 'solov', restoring: { account: { siteId: 'solov-api', userId: 42 }, retrying: true } }, 'solov')).toBe('solov-api')
  })

  it('treats a session without the restoring mark as settled', () => {
    expect(sessionRestoring({ authenticated: false })).toBe(false)
    expect(sessionRestoring({ ...restored, restoring: { account: null } })).toBe(false)
    expect(sessionScope(restored)).toBe(accountScope(restored))
  })
})
