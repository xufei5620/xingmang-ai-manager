import { describe, expect, it } from 'vitest'
import { parseSettingsViewport, parseViewport, parseSetupSummary, createSetupPresentation } from './guide'
import { panelOperationAllowed } from './policy'

const area = { width: 1200, height: 800 }
const bounds = { x: 120, y: 64, width: 520, height: 220 }
const request = { bounds, tool: 'codex', dark: false }
describe('authenticated tool setup', () => {
  it('allows only named tools, state enums and complete visible rectangles', () => {
    expect(parseViewport(request, area, 1.25)).toEqual(request)
    for (const value of [null, {}, [], { ...request, tool: 'unknown' }, { ...request, tool: 'gemini' }, { ...request, tool: 'claudeDesktop' },
      { ...request, command: 'install' }, { ...request, dark: 1 },
      ...[{ x: -1 }, { y: 0 }, { height: 0 }, { width: 35 }, { x: 1000 }, { y: 680 },
        { y: NaN }, { action: 'run' }].map((change) => ({ ...request, bounds: { ...bounds, ...change } })),
    ]) expect(parseViewport(value, area, 1)).toBeNull()
    expect(parseViewport(request, area, 2)).toBeNull()
    expect(parseSetupSummary({ codex: 'ready', grok: 'busy' })).toEqual({ codex: 'ready', grok: 'busy' })
    for (const item of [null, ['ready'], { account: 'ready' }, { codex: {} }, { claude: 'text' },
      { codexDesktop: 'installed', name: 'name' }, { constructor: 'ready' }]) expect(parseSetupSummary(item)).toBeNull()
  })
  it('never exposes stale controls during switches or account changes', () => {
    const guide = createSetupPresentation()
    const viewport = parseViewport(request, area, 1)!
    const normal = { ...bounds, y: 90 }
    expect(guide.placement(normal)).toEqual(normal)
    expect(guide.change(viewport)).toBe(true)
    const first = guide.view().revision
    expect(guide.placement(normal)).toBeNull()
    expect(guide.rendered(first)).toBe(true)
    expect(guide.placement(null)).toEqual(bounds)
    expect(guide.change({ ...viewport, bounds: normal })).toBe(false)
    expect(guide.placement(null)).toEqual(normal)
    guide.change({ ...viewport, tool: 'grok' })
    expect(guide.rendered(first)).toBe(false)
    expect(guide.placement(normal)).toBeNull()
    guide.change(null)
    expect(guide.placement(normal)).toBeNull()
    guide.rendered(guide.view().revision)
    expect(guide.placement(normal)).toEqual(normal)
    guide.change(null, true)
    expect(guide.placement(normal)).toBeNull()
  })
  it('permits a single named provider and rejects blanket provisioning', () => {
    const target = { target: 'claudeDesktop', siteId: 'solov-api', userId: 1 }
    const sync = 'account:sync-managed-cli-keys'
    expect(panelOperationAllowed(sync, [target])).toBe(true)
    for (const args of [[], [{}], [target, {}], [{ ...target, scope: 'all' }], [{ ...target, userId: 0 }],
      [{ ...target, siteId: 'other' }], [{ ...target, target: 'codex' }]]) expect(panelOperationAllowed(sync, args)).toBe(false)
    for (const providers of [[], ['gemini'], ['claude', 'codex'], ['codex', 'codex'], ['codex']]) {
      expect(panelOperationAllowed('account:configure-managed-clis', [{ providers }])).toBe(providers.length === 1 && providers[0] === 'codex')
    }
  })
})

describe('embedded settings in the trusted surface', () => {
  const account = { section: 'account', dark: false, offset: 0, bounds }
  it('limits the sections, clip offset, zoom and visible area', () => {
    for (const section of ['account', 'recharge', 'agent-codex', 'agent-claude', 'agent-grok', 'agent-antigravity', 'agent-workbuddy']) {
      expect(parseSettingsViewport({ ...account, section }, area, 1.25)).toMatchObject({ section, tool: null, bounds })
    }
    for (const entry of [{ section:'wallet' }, { section:'tools' }, { section:'agent-unknown' },
      { section:'agent-codexDesktop' }, { section:'agent-gemini' }, { offset:-1 }, { offset:Infinity }, { offset:1.5 }, { offset:32769 },
      { dark:'yes' }, { tool:'claude' }, { bounds:{ ...bounds, y:10 } }, { bounds:{ ...bounds, action:'install' } }]) {
      expect(parseSettingsViewport({ ...account, ...entry }, area, 1)).toBeNull()
    }
    expect(parseSettingsViewport(account, area, 2)).toBeNull()
    expect(parseViewport(account, area, 1)).toBeNull()
  })

  it('waits for the target agent before showing controls even at the same coordinates', () => {
    const view = createSetupPresentation()
    const show = (section: string) => view.change(parseSettingsViewport({ ...account, section }, area, 1))
    show('agent-claude')
    const first = view.view().revision
    expect(view.rendered(first)).toBe(true)
    expect(view.placement(null)).toEqual(bounds)
    show('agent-codex')
    expect(view.rendered(first)).toBe(false)
    expect(view.placement(null)).toBeNull()
    expect(view.rendered(view.view().revision)).toBe(true)
    expect(view.placement(null)).toEqual(bounds)
  })

  it('keeps a clipped payment hidden, and switches only after the next page paints', () => {
    const guide = createSetupPresentation()
    const page = { ...account, section:'recharge' }
    guide.change(parseSettingsViewport(page, area, 1))
    const first = guide.view().revision
    expect(guide.placement(bounds)).toBeNull()
    expect(guide.rendered(first)).toBe(true)
    expect(guide.placement(null)).toEqual(bounds)
    guide.change(parseSettingsViewport({ ...page, bounds:null }, area, 1))
    expect(guide.placement(bounds)).toBeNull()
    expect(guide.view().section).toBe('recharge')
    guide.change(parseSettingsViewport({ ...page, offset:81 }, area, 1))
    expect(guide.placement(null)).toEqual(bounds)
    guide.change(parseSettingsViewport(account, area, 1))
    expect(guide.placement(bounds)).toBeNull()
    expect(guide.rendered(first)).toBe(false)
    expect(guide.rendered(guide.view().revision)).toBe(true)
    expect(guide.placement(null)).toEqual(bounds)
  })
})
