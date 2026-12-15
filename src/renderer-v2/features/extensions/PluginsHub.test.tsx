import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { V2Bridge } from '../../types'
import { HubDeleteConfirmDialog, HubMarketRemoveDialog, HubPluginTabs, PluginsHub, hubDetailAddLabel, hubRowLabel } from './PluginsHub'
import { familyNames, hubChoiceNote, hubInstallLabel, HubToolChooser, HubToolPicker } from './PluginsHubDialogs'
import type { HubEntry } from './plugins-hub-model'

type Item = Awaited<ReturnType<V2Bridge['listProviderExtensions']>>['items'][number]

function installed(provider: 'claude' | 'codex' | 'grok'): { provider: 'claude' | 'codex' | 'grok'; item: Item } {
  return {
    provider,
    item: {
      provider, kind: 'mcp', id: 'browser', name: 'browser', description: '', installed: true, enabled: true, scope: 'user',
      currentVersion: null, latestVersion: null, source: { kind: 'native', locator: null, reference: null },
      update: { state: 'unsupported', reason: '', checkedAt: null },
      operations: { install: true, uninstall: true, enable: true, disable: true, update: false },
    },
  }
}

const browser: HubEntry = {
  key: 'mcp:browser', kind: 'mcp', name: '浏览器', summary: '让 AI 自己打开网页', group: 'common',
  supported: ['claude', 'codex', 'grok'], installs: [installed('claude'), installed('codex')], available: {},
}

describe('plugins hub', () => {
  it('reads each row as its name, where it can go and where it already is', () => {
    expect(hubRowLabel(browser)).toBe('浏览器，能装到：Claude、GPT、Grok；已装到：Claude、GPT')
    expect(hubRowLabel({ ...browser, installs: [] })).toBe('浏览器，能装到：Claude、GPT、Grok')
  })

  it('names the families in sidebar order and counts the targets on the install button', () => {
    expect(familyNames(['grok', 'claude', 'codex'])).toBe('Claude、GPT、Grok')
    expect(hubInstallLabel(1)).toBe('安装')
    expect(hubInstallLabel(2)).toBe('装到 2 个')
  })

  it('says why a family cannot be ticked in the approved words', () => {
    expect(hubChoiceNote({ state: 'installed', installs: [] }, 'claude')).toBe('已安装')
    expect(hubChoiceNote({ state: 'tool-missing' }, 'grok')).toBe('本机尚未安装 Grok CLI')
    expect(hubChoiceNote({ state: 'vendor-only', vendor: 'claude' }, 'codex')).toBe('插件格式因工具而异，此项仅提供 Claude 版本')
    expect(hubChoiceNote({ state: 'addable' }, 'codex')).toBeNull()
  })

  it('ticks installed families greyed, offers the home page for a missing tool and leaves the rest to pick', () => {
    const html = renderToStaticMarkup(createElement(HubToolPicker, {
      entry: { ...browser, installs: [installed('claude')], curated: undefined },
      context: { tools: ['claude', 'codex'] },
      selected: ['codex'],
      onToggle: () => undefined,
      onOpenHome: () => undefined,
      testId: 'picker',
    }))
    expect(html).toContain('aria-label="装到哪里"')
    expect(html).toMatch(/aria-pressed="true" disabled="" data-testid="picker-claude"/)
    expect(html).toMatch(/aria-pressed="true" data-testid="picker-codex"/)
    expect(html).toMatch(/aria-pressed="false" disabled="" data-testid="picker-grok"/)
    expect(html).toContain('Claude Code，以及 Claude 桌面端里的 Claude Code')
    expect(html).toContain('Codex CLI 和 Codex 桌面端均可使用')
    expect(html).toContain('已安装')
    expect(html).toContain('本机尚未安装 Grok CLI')
    expect(html).toContain('data-testid="picker-grok-home"')
  })

  // C4-43：装到一半「前往首页安装」跟别的选项一起灰着，不能借它把正在装的框关掉。
  it('greys the home page shortcut with the rest of the picker while an install is running', () => {
    const html = renderToStaticMarkup(createElement(HubToolPicker, {
      entry: { ...browser, installs: [installed('claude')], curated: undefined },
      context: { tools: ['claude', 'codex'] },
      selected: ['codex'],
      onToggle: () => undefined,
      onOpenHome: () => undefined,
      disabled: true,
      testId: 'picker',
    }))
    expect(html).toMatch(/aria-pressed="true" disabled="" data-testid="picker-codex"/)
    expect(html.match(/<button[^>]*data-testid="picker-grok-home"[^>]*>/)?.[0]).toContain('disabled=""')
  })

  it('passes busy to the uninstall and marketplace removal confirmation dialogs so Esc and 取消 stay locked mid-operation', () => {
    const deleteBusyHtml = renderToStaticMarkup(createElement(HubDeleteConfirmDialog, {
      deletion: { entry: browser, install: installed('claude') },
      codexViaDesktop: false,
      busy: true,
      otherBusy: false,
      onClose: () => undefined,
      onConfirm: () => undefined,
    }))
    expect(deleteBusyHtml).toContain('data-testid="hub-delete-dialog"')
    expect(deleteBusyHtml).toMatch(/data-modal-close="true"[^>]*disabled=""/)
    expect(deleteBusyHtml).toMatch(/<button[^>]*disabled=""[^>]*><span>取消<\/span><\/button>/)
    expect(deleteBusyHtml).toMatch(/data-testid="hub-delete-confirm"[^>]*aria-busy="true"/)

    const marketBusyHtml = renderToStaticMarkup(createElement(HubMarketRemoveDialog, {
      marketRemoval: 'community-market',
      busy: true,
      otherBusy: false,
      onClose: () => undefined,
      onConfirm: () => undefined,
    }))
    expect(marketBusyHtml).toContain('data-testid="plugins-market-delete-dialog"')
    expect(marketBusyHtml).toMatch(/data-modal-close="true"[^>]*disabled=""/)
    expect(marketBusyHtml).toMatch(/<button[^>]*disabled=""[^>]*><span>取消<\/span><\/button>/)
    expect(marketBusyHtml).toMatch(/data-testid="plugins-market-delete-confirm"[^>]*aria-busy="true"/)
  })

  it('uses the shared sliding pill tabs for recommended and custom plugins', () => {
    const html = renderToStaticMarkup(createElement(HubPluginTabs, {
      value: 'custom',
      onChange: () => undefined,
    }))
    expect(html).toContain('class="xm-tabs xm-tabs-pill"')
    expect(html).toContain('class="xm-choice-indicator"')
    expect(html).toContain('role="tablist"')
    expect(html).toContain('aria-label="插件"')
    expect(html).toContain('data-testid="hub-tabs"')
    expect(html).toMatch(/aria-selected="false"[^>]*>推荐<\/button>/)
    expect(html).toMatch(/aria-selected="true"[^>]*>自己加的<\/button>/)
    expect(html).toContain('aria-controls="v2-hub-plugins-panel"')
  })

  it('uses 安装 on detail page when nothing is installed yet, and 装到… only for additional targets', () => {
    expect(hubDetailAddLabel({ installs: [] }, ['claude', 'codex'])).toBe('安装')
    expect(hubDetailAddLabel({ installs: [] }, ['claude'])).toBe('安装')
    expect(hubDetailAddLabel({ installs: [installed('claude')] }, ['codex'])).toBe('装到 GPT')
    expect(hubDetailAddLabel({ installs: [installed('claude')] }, ['codex', 'grok'])).toBe('装到更多')
  })

  it('uses a compact top switcher without a 230px secondary sidebar and labels row install buttons clearly', () => {
    const html = renderToStaticMarkup(createElement(PluginsHub, {
      api: {} as V2Bridge,
      installedProviders: ['claude', 'codex'],
    }))
    expect(html).not.toContain('v2-hub-side"')
    expect(html).toContain('class="v2-hub-topbar"')
    expect(html).toContain('data-testid="hub-nav-plugins"')
    expect(html).toContain('data-testid="hub-nav-skills"')
    expect(html).toContain('class="v2-hub-side-label"')
    expect(html).toContain('class="v2-hub-install-btn"')
    expect(html).toContain('>安装</button>')
    const chooser = renderToStaticMarkup(createElement(HubToolChooser, {
      tools: ['claude', 'codex'],
      onChoose: () => undefined,
      onClose: () => undefined,
    }))
    expect(chooser).toContain('v2-hub-dialog-lead')
    expect(chooser).toContain('插件格式因工具而异')
  })
})
