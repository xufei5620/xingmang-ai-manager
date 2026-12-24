import { describe, expect, it, vi } from 'vitest'
import { inheritedKeyExpiredMessage } from '../../../../electron/account-key-quota'
import { account, client, fixture } from './fixtures.test-support'
import { connectAccountTools } from './index'

describe('Orca desktop auto-connect', () => {
  it('does not send a billable Claude Desktop probe merely because a session was restored', async () => {
    const { api, clients, session, owned } = fixture()
    owned('claude')
    clients.push(client('claudeDesktop'))
    const result = await connectAccountTools(api, session, 'restore')
    expect(result.warnings.join()).toContain('主动登录')
    expect(api.configureExternalTool).not.toHaveBeenCalled()
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it('leaves an empty account alone until the customer selects Claude Desktop', async () => {
    const { api, clients, session } = fixture()
    clients.push(client('claudeDesktop'))
    const result = await connectAccountTools(api, session, 'login')
    expect(result.connected).toEqual([])
    expect(result.warnings.join()).toContain('无需先安装 Claude Code')
    expect(result.warnings.join()).toContain('接入当前账号')
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureExternalTool).not.toHaveBeenCalled()
    expect(api.listAccountKeyModels).not.toHaveBeenCalled()
  })

  it.each(['solov', 'solov-api'] as const)('prepares only Claude Desktop for the current %s account and reads back the key ID', async (site) => {
    const { api, clients, session } = fixture(site, site === 'solov' ? 'direct' : 'primary')
    clients.push(client('claudeDesktop'))
    vi.mocked(api.syncManagedCliKeys).mockImplementationOnce(async () => {
      vi.mocked(api.getAccountKeys).mockResolvedValue({ page: 1, pageSize: 100, total: 1,
        keys: [{ id: 57, group: 'Claude', name: 'test', maskedKey: '', status: 1, unlimitedQuota: true, remainQuota: 0,
          usedQuota: 0, createdAt: '', accessedAt: null, expiredAt: null }] })
      return { ready: [{ provider: 'claude', group: 'Claude', name: 'test' }], failed: [] }
    })
    const connect = () => connectAccountTools(api, session, 'claudeDesktop')
    const results = await Promise.all([connect(), connect()])
    expect(results).toEqual(Array(2).fill({ connected: ['Claude Desktop'], warnings: [] }))
    expect(api.syncManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ target: 'claudeDesktop', siteId: site, userId: 72 })
    expect(api.getAccountKeys).toHaveBeenCalledTimes(2)
    expect(api.scanSystem).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureExternalTool).toHaveBeenCalledExactlyOnceWith('claudeDesktop', {
      automatic: true, credential: { kind: 'account', keyId: 57 }, model: 'claude-opus-5-5',
    })
  })

  it.each(['refused', 'wrong-provider', 'empty', 'not-listed', 'thrown'] as const)(
    'never falls back to a full sync or a CLI write when Claude Desktop preparation is %s', async (reason) => {
      const { api, clients, session } = fixture()
      clients.push(client('claudeDesktop'))
      vi.mocked(api.syncManagedCliKeys).mockImplementationOnce(async () => {
        if (reason === 'thrown') throw new Error('private-detail')
        return {
          ready: reason === 'empty' ? [] : [{ provider: reason === 'wrong-provider' ? 'codex' : 'claude', group: 'Claude', name: 'test' }],
          failed: reason === 'refused' ? [{ provider: 'claude', group: 'Claude', message: 'private-detail' }] : [],
        }
      })
      const result = await connectAccountTools(api, session, 'claudeDesktop')
      expect(result.connected).toEqual([])
      expect(result.warnings.join()).toContain('重试')
      expect(result.warnings.join()).not.toContain('private-detail')
      expect(api.syncManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ target: 'claudeDesktop', siteId: 'solov', userId: 72 })
      expect(api.getAccountKeys).toHaveBeenCalledTimes(reason === 'not-listed' ? 2 : 1)
      expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
      expect(api.configureExternalTool).not.toHaveBeenCalled()
    })

  it.each(['switched-before', 'switched-during', 'signed-back-in', 'now-running', 'cancelled'] as const)(
    'revalidates account and desktop eligibility around single-key preparation for %s', async (reason) => {
      const { api, clients, session, user, change, listeners } = fixture()
      let active = true
      clients.push(client('claudeDesktop'))
      vi.mocked(api.getAccountKeys).mockImplementationOnce(async () => {
        if (reason === 'switched-before') user.current = account('solov-api')
        return { page: 1, pageSize: 100, total: 0, keys: [] }
      })
      vi.mocked(api.syncManagedCliKeys).mockImplementationOnce(async () => {
        if (reason === 'switched-during') user.current = account('solov-api')
        if (reason === 'signed-back-in') {
          change({ authenticated: false, account: null })
          change(session)
        }
        if (reason === 'now-running') clients[0].running = true
        if (reason === 'cancelled') active = false
        return { ready: [{ provider: 'claude', group: 'Claude', name: 'test' }], failed: [] }
      })
      const result = await connectAccountTools(api, session, 'claudeDesktop', () => active)
      expect(result.connected).toEqual([])
      if (reason.startsWith('switched') || reason === 'signed-back-in') expect(result.warnings.join()).toContain('账号已变化')
      expect(api.syncManagedCliKeys).toHaveBeenCalledTimes(reason === 'switched-before' ? 0 : 1)
      expect(api.getAccountKeys).toHaveBeenCalledTimes(1)
      expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
      expect(api.configureExternalTool).not.toHaveBeenCalled()
      expect(listeners.size).toBe(0)
    })

  it('uses an existing owned Claude source without installing or configuring the CLI', async () => {
    const { api, clients, session, owned } = fixture()
    clients.push(client('claudeDesktop'))
    owned('claude')
    expect(await connectAccountTools(api, session, 'claudeDesktop')).toEqual({ connected: ['Claude Desktop'], warnings: [] })
    expect(api.configureExternalTool).toHaveBeenCalledExactlyOnceWith('claudeDesktop', {
      automatic: true, credential: { kind: 'configured', provider: 'claude' }, model: 'claude-opus-5-5',
    })
    expect(api.scanSystem).not.toHaveBeenCalled()
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
  })

  it('keeps the normal CLI login bootstrap when Claude Desktop is also waiting', async () => {
    const { api, clients, session, system } = fixture()
    clients.push(client('claudeDesktop'))
    system.clis.claude.installed = true
    vi.mocked(api.syncManagedCliKeys).mockResolvedValue({ ready: [{ provider: 'claude', group: 'Claude', name: 'test' }], failed: [] })
    const result = await connectAccountTools(api, session, 'login')
    expect(result.connected).toEqual(['Claude Code', 'Claude Desktop'])
    expect(api.syncManagedCliKeys).toHaveBeenCalledTimes(1)
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ providers: ['claude'], preferredModels: {} })
    expect(api.configureExternalTool).toHaveBeenCalledTimes(1)
  })

  it('does not use the desktop login to provision a protected CLI profile', async () => {
    const { api, clients, session, system, owned } = fixture()
    clients.push(client('claudeDesktop'))
    system.clis.claude.installed = true
    owned('claude', { configurationOwnership: 'manual' })
    const result = await connectAccountTools(api, session, 'login')
    expect(result.connected).toEqual([])
    expect(result.warnings.join()).toContain('保留')
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureExternalTool).not.toHaveBeenCalled()
  })

  it('does not provision new keys on an unavailable account list', async () => {
    const { api, clients, session } = fixture()
    clients.push(client('claudeDesktop'))
    vi.mocked(api.getAccountKeys).mockRejectedValue(new Error('unavailable'))
    const result = await connectAccountTools(api, session, 'claudeDesktop')
    expect(result.connected).toEqual([])
    expect(result.warnings.join()).toContain('重试')
    expect(result.warnings.join()).not.toContain('创建')
    expect(result.warnings.join()).not.toContain('unavailable')
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureExternalTool).not.toHaveBeenCalled()
  })

  it.each(['disabled', 'incomplete', 'wrong-page'] as const)(
    'does not mistake a %s list for a verified empty Claude Desktop account', async (reason) => {
      const { api, clients, session } = fixture()
      clients.push(client('claudeDesktop'))
      vi.mocked(api.getAccountKeys).mockResolvedValue({
        page: reason === 'wrong-page' ? 2 : 1, pageSize: 100, total: reason === 'wrong-page' ? 0 : 1,
        keys: reason === 'disabled' ? [{ id: 51, group: 'Claude', name: 'test', maskedKey: '', status: 2, unlimitedQuota: true,
          remainQuota: 0, usedQuota: 0, createdAt: '', accessedAt: null, expiredAt: null }] : [],
      })
      const result = await connectAccountTools(api, session, 'claudeDesktop')
      expect(result.connected).toEqual([])
      expect(result.warnings).toHaveLength(1)
      expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
      expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
      expect(api.configureExternalTool).not.toHaveBeenCalled()
    })

  it.each([[inheritedKeyExpiredMessage, '确认'], ['不可使用分组', '联系客服']] as const)(
    'offers an actionable next step for a blocked Claude Desktop account (%s)', async (message, action) => {
      const { api, clients, session } = fixture()
      clients.push(client('claudeDesktop'))
      vi.mocked(api.syncManagedCliKeys).mockResolvedValue({ ready: [], failed: [{ provider: 'claude', group: 'Claude', message }] })
      const result = await connectAccountTools(api, session, 'claudeDesktop')
      expect(result.connected).toEqual([])
      expect(result.warnings.join()).toContain(action)
      expect(api.syncManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ target: 'claudeDesktop', siteId: 'solov', userId: 72 })
      expect(api.configureExternalTool).not.toHaveBeenCalled()
    })

  it('keeps a change to the source model made during automatic configuration', async () => {
    const { api, clients, session, owned } = fixture()
    owned('codex')
    clients.push(client('workbuddy'))
    vi.mocked(api.listConfiguredModels).mockImplementation(async () => {
      owned('codex', { model: 'another-model' })
      return ['gpt-6.1-sol']
    })
    expect((await connectAccountTools(api, session, 'workbuddy')).connected).toEqual([])
    expect(api.configureExternalTool).not.toHaveBeenCalled()
  })

  it('adds a WorkBuddy entry using the owned CLI credential without supplying a secret', async () => {
    const { api, clients, session, owned } = fixture()
    owned('codex')
    clients.push(client('workbuddy', { configurationSource: 'other', running: true }), client('claudeDesktop'))
    expect(await connectAccountTools(api, session, 'workbuddy')).toEqual({ connected: ['WorkBuddy'], warnings: [] })
    expect(api.configureExternalTool).toHaveBeenCalledExactlyOnceWith('workbuddy', {
      credential: { kind: 'configured', provider: 'codex' }, model: 'gpt-6.1-sol', automatic: true,
    })
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it('does not borrow a different account or third-party key even when the address matches', async () => {
    const { api, clients, session, owned } = fixture()
    owned('codex', { configurationOwnership: 'unknown' })
    owned('claude', { configurationOwnership: 'manual' })
    clients.push(client('workbuddy'))
    expect((await connectAccountTools(api, session, 'workbuddy')).warnings.join()).toContain('没有可自动使用')
    expect(api.listConfiguredModels).not.toHaveBeenCalled()
    expect(api.configureExternalTool).not.toHaveBeenCalled()
  })

  it('uses only the current account key ID for an eligible Claude Desktop install', async () => {
    const { api, clients, session } = fixture('solov-api', 'primary')
    clients.push(client('claudeDesktop'))
    vi.mocked(api.getAccountKeys).mockResolvedValue({
      page: 1, pageSize: 100, total: 1,
      keys: [{ id: 51, group: 'Claude', name: 'test', maskedKey: '', status: 1, unlimitedQuota: true, remainQuota: 0,
        usedQuota: 0, createdAt: '', accessedAt: null, expiredAt: null }],
    })
    expect(await connectAccountTools(api, session, 'claudeDesktop')).toEqual({ connected: ['Claude Desktop'], warnings: [] })
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureExternalTool).toHaveBeenCalledExactlyOnceWith('claudeDesktop', {
      credential: { kind: 'account', keyId: 51 }, model: 'claude-opus-5-5', automatic: true,
    })
  })

  it.each([{ running: true }, { cachedAt: 'then' }, { officialAccount: true }, { pristine: false }, { ccSwitchProfile: true },
    { detectionError: 'bad' }, { configurationError: 'bad' }, { installed: false }, { configurationSource: 'other' as const }])(
    'preserves an ineligible Claude Desktop installation %j', async (patch) => {
      const { api, clients, session, owned } = fixture()
      owned('claude')
      clients.push(client('claudeDesktop', patch))
      const result = await connectAccountTools(api, session, 'claudeDesktop')
      expect(result.connected).toEqual([])
      expect(result.warnings.length).toBeGreaterThan(0)
      expect(api.configureExternalTool).not.toHaveBeenCalled()
      expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
      expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    },
  )

  it('revalidates the user and the original installation after loading models', async () => {
    const { api, clients, session, owned, user } = fixture()
    owned('claude')
    clients.push(client('claudeDesktop'))
    vi.mocked(api.listConfiguredModels).mockImplementation(async () => {
      user.current = account('solov-api')
      return ['claude-opus-5-5']
    })
    const result = await connectAccountTools(api, session, 'claudeDesktop')
    expect(result.warnings.join()).toContain('账号已变化')
    expect(api.configureExternalTool).not.toHaveBeenCalled()
  })

  it('rejects installation changes while looking up a model', async () => {
    const { api, clients, session, owned } = fixture()
    owned('codex')
    clients.push(client('workbuddy'))
    vi.mocked(api.listConfiguredModels).mockImplementation(async () => {
      clients[0].workBuddyEditions = ['domestic', 'overseas']
      return ['gpt-6.1-sol']
    })
    expect((await connectAccountTools(api, session, 'workbuddy')).connected).toEqual([])
    expect(api.configureExternalTool).not.toHaveBeenCalled()
  })

  it('distinguishes saving from passing the external connection check', async () => {
    const { api, clients, session, owned } = fixture()
    owned('codex')
    clients.push(client('workbuddy'))
    vi.mocked(api.configureExternalTool).mockImplementation(async (tool, { model }) => ({
      tool, model, outcome: 'configured', connection: null, connectionVerified: false, message: '', path: '',
      files: [], backups: [], restartRequired: true,
    }))
    const result = await connectAccountTools(api, session, 'workbuddy')
    expect(result.connected).toEqual([])
    expect(result.warnings.join()).toContain('自检未通过')
  })

  it('ignores retired desktop apps and leaves an official Google account untouched', async () => {
    const { api, clients, session } = fixture()
    clients.push(client('opencode'))
    vi.mocked(api.inspectAntigravity).mockResolvedValue({ supported: true, cliInstalled: false, desktopInstalled: true, official: true, configured: false })
    expect((await connectAccountTools(api, session, 'restore')).warnings.join()).toContain('Google')
    expect(api.configureExternalTool).not.toHaveBeenCalled()
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it('accepts Antigravity only after the host confirms the desktop is configured', async () => {
    const { api, session } = fixture()
    vi.mocked(api.inspectAntigravity).mockResolvedValue({ supported: true, cliInstalled: false, desktopInstalled: true, configured: true })
    expect(await connectAccountTools(api, session, 'antigravity')).toEqual({ connected: ['Antigravity'], warnings: [] })
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.scanExternalClients).not.toHaveBeenCalled()
  })
})
