import { describe, expect, it } from 'vitest'
import { resolveDefaultTool, type FirstRunCustomerProfile, type FirstRunProvider } from './default-tool'

function providers(availability: Record<string, FirstRunProvider['availability']>): FirstRunProvider[] {
  return ['dsh', 'claude', 'codex'].map((id) => ({
    id, displayName: id, homepageFeatured: true, availability: availability[id] ?? 'not-installed', billingSource: { activeSource: 'xingmang-account' },
  }))
}

function profile(value: Partial<FirstRunCustomerProfile> = {}): FirstRunCustomerProfile {
  return { customerKind: 'returning', explicitDefaultProviderId: null, lastUsedProviderId: null, ...value }
}

describe('resolveDefaultTool', () => {
  it.each([
    ['chosen', profile({ explicitDefaultProviderId: 'codex', lastUsedProviderId: 'claude' }), { codex: 'ready', claude: 'ready' }, 'codex', 'returning-explicit-ready', false],
    ['chosen but uninstalled', profile({ explicitDefaultProviderId: 'codex' }), { claude: 'ready' }, 'codex', 'returning-explicit-uninstalled-awaiting-install', false],
    ['recent', profile({ lastUsedProviderId: 'codex' }), { codex: 'ready', claude: 'ready' }, 'codex', 'returning-recent-ready', false],
    ['recent but uninstalled', profile({ lastUsedProviderId: 'codex' }), { claude: 'ready' }, 'claude', 'returning-installed-ready', false],
    ['recent, uninstalled, nothing else', profile({ lastUsedProviderId: 'codex' }), {}, 'codex', 'returning-explicit-uninstalled-awaiting-install', false],
    ['nothing installed', profile(), {}, 'dsh', 'new-builtin-dsh', true],
    ['new customer', profile({ customerKind: 'new' }), { codex: 'ready' }, 'dsh', 'new-builtin-dsh', true],
    ['no DeepSeek, one ready', profile({ customerKind: 'new' }), { dsh: 'not-configured', codex: 'ready' }, 'codex', 'new-fallback-ready', false],
    ['no DeepSeek, none ready', profile({ customerKind: 'new' }), { dsh: 'not-configured' }, 'claude', 'new-fallback-installable', true],
    ['nothing usable', profile({ customerKind: 'new' }), { dsh: 'not-configured', claude: 'not-configured', codex: 'unsupported-on-platform' }, null, 'none-available', false],
  ] as const)('%s', (_name, customer, availability, id, tier, autoInstall) => {
    const result = resolveDefaultTool(customer, providers(availability))
    expect([result.effectiveProviderId, result.resolutionTier, result.autoInstallAllowed]).toEqual([id, tier, autoInstall])
    if (id === null) expect(result.notice).toContain('暂无可用工具')
    else expect(result.notice).toBeNull()
    if (id) expect(result.billingSourceKind).toBe('xingmang-account')
  })

  it.each([
    ['chosen', profile({ explicitDefaultProviderId: 'codex' }), { codex: 'unavailable', claude: 'ready' }, 'codex'],
    ['chosen by a new customer', profile({ customerKind: 'new', explicitDefaultProviderId: 'codex' }), { codex: 'unavailable' }, 'codex'],
    ['recent', profile({ lastUsedProviderId: 'claude' }), { claude: 'unavailable' }, 'claude'],
    ['used on the first day', profile({ customerKind: 'new', lastUsedProviderId: 'claude' }), { claude: 'unavailable' }, 'claude'],
    ['DeepSeek on the first day', profile({ customerKind: 'new' }), { dsh: 'unavailable', codex: 'ready' }, 'dsh'],
    ['neither, but one may be installed', profile(), { codex: 'unavailable' }, 'codex'],
  ] as const)('keeps a tool that cannot be reached for now and downloads nothing (%s)', (_name, customer, availability, id) => {
    expect(resolveDefaultTool(customer, providers(availability))).toMatchObject({
      effectiveProviderId: id, autoInstallAllowed: false, showInstallAction: false, notice: `${id} 暂时无法连接，请稍后重试。`,
    })
  })

  it('never downloads by itself for a returning customer whose tool is gone for good', () => {
    expect(resolveDefaultTool(profile({ explicitDefaultProviderId: 'codex' }), providers({ codex: 'not-configured' }))).toMatchObject({
      effectiveProviderId: 'dsh', autoInstallAllowed: false, showInstallAction: true,
    })
  })

  it('does not send a customer to support while tools are only out of reach', () => {
    const [first] = providers({ dsh: 'unavailable' })
    const result = resolveDefaultTool(profile({ customerKind: 'new' }), [{ ...first, id: 'other', homepageFeatured: false }])
    expect(result).toMatchObject({ effectiveProviderId: null, notice: '工具暂时无法连接，请稍后重试。' })
  })

  it.each([
    ['new', 'claude', { claude: 'not-configured', codex: 'ready', dsh: 'unavailable' }, 'claude 暂时无法使用，已改用 codex。'],
    ['returning', 'claude', { claude: 'not-configured', codex: 'ready' }, 'claude 暂时无法使用，已改用 codex。'],
    ['new', 'gone', {}, '所选工具暂时无法使用，已改用 dsh。'],
  ] as const)('explains the change only when the chosen tool stopped working (%s, %s)', (customerKind, explicitDefaultProviderId, availability, notice) => {
    expect(resolveDefaultTool(profile({ customerKind, explicitDefaultProviderId }), providers(availability)).notice).toBe(notice)
  })
})
