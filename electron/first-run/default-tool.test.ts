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
    ['nothing installed', profile(), {}, 'dsh', 'new-builtin-dsh', true],
    ['new customer', profile({ customerKind: 'new' }), { codex: 'ready' }, 'dsh', 'new-builtin-dsh', true],
    ['no DeepSeek, one ready', profile({ customerKind: 'new' }), { dsh: 'not-configured', codex: 'ready' }, 'codex', 'new-fallback-ready', false],
    ['no DeepSeek, none ready', profile({ customerKind: 'new' }), { dsh: 'not-configured' }, 'claude', 'new-fallback-installable', true],
    ['nothing usable', profile({ customerKind: 'new' }), { dsh: 'not-configured', claude: 'unavailable', codex: 'unsupported-on-platform' }, null, 'none-available', false],
  ] as const)('%s', (_name, customer, availability, id, tier, autoInstall) => {
    const result = resolveDefaultTool(customer, providers(availability))
    expect([result.effectiveProviderId, result.resolutionTier, result.autoInstallAllowed]).toEqual([id, tier, autoInstall])
    expect(result.notice === null).toBe(id !== null)
    if (id) expect(result.billingSourceKind).toBe('xingmang-account')
  })

  it.each([
    ['new', 'claude', { claude: 'not-configured', codex: 'ready', dsh: 'unavailable' }, 'claude 暂时无法使用，已改用 codex。'],
    ['returning', 'claude', { claude: 'unavailable', codex: 'ready' }, 'claude 暂时无法使用，已改用 codex。'],
    ['new', 'gone', {}, '所选工具暂时无法使用，已改用 dsh。'],
  ] as const)('explains the change only when the chosen tool stopped working (%s, %s)', (customerKind, explicitDefaultProviderId, availability, notice) => {
    expect(resolveDefaultTool(profile({ customerKind, explicitDefaultProviderId }), providers(availability)).notice).toBe(notice)
  })
})
