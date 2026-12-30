import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { sampleBundles, samplePlugins, sampleSkills } from '../../fixtures/plugins'
import { PluginsPage, type PluginsPageProps } from './PluginsPage'
import type { ExtensionItem } from './types'

function doNothing() {}

function draw(props: Partial<PluginsPageProps> = {}): string {
  return renderToStaticMarkup(
    <PluginsPage
      state={{ status: 'ready', items: [...samplePlugins, ...sampleSkills], bundles: sampleBundles, problems: [] }}
      onReload={doNothing}
      onAdd={doNothing}
      onAddTogether={doNothing}
      onToggle={doNothing}
      onRemove={doNothing}
      {...props}
    />,
  )
}

const ready = (items: ReadonlyArray<ExtensionItem>, problems: ReadonlyArray<string> = []) => ({ status: 'ready' as const, items, bundles: [], problems })

describe('plugins page', () => {
  it('uses the page name for search and identifies external services in the combined section', () => {
    const markup = draw({ initialTab: 'mine' })
    expect(markup).toContain('placeholder="搜索技能插件"')
    expect(markup).toContain('aria-label="搜索技能插件"')
    expect(markup).toContain('<h2>插件和外部服务（MCP）</h2>')
  })

  it('shows bundles, categories and what is already added', () => {
    const markup = draw()
    for (const text of ['办公套件', '办公协作', '生活服务', '飞书', '全部添加']) expect(markup).toContain(text)
    expect(markup).toContain('aria-label="添加 钉钉"')
    expect(markup).not.toContain('aria-label="添加 飞书"')
  })

  it('leaves the customize button out until something behind it works', () => {
    expect(draw()).not.toContain('自定义')
    expect(draw({ onImportFolder: doNothing })).toContain('自定义')
  })

  it('shows the pending import while keeping the menu available for other actions', () => {
    const markup = draw({ onImportFolder: doNothing, onImportArchive: doNothing, onConnectServer: async () => null, importing: true })
    const trigger = markup.match(/<button[^>]*aria-haspopup="menu"[^>]*>.*?<\/button>/)?.[0]
    expect(trigger).toContain('正在导入')
    expect(trigger).toContain('aria-busy="true"')
    expect(trigger).not.toContain('disabled')
  })

  it('shows only the own page when nothing is recommended', () => {
    const own = { ...sampleSkills[0], listed: false }
    const markup = draw({ state: ready([own]) })
    expect(markup).not.toContain('role="radiogroup"')
    expect(markup).toContain('暂无插件')
    expect(markup).toContain('aria-label="使用 表格处理"')
  })

  it('says what to do next when nothing has been added', () => {
    const recommended = { ...samplePlugins[0], installs: [] }
    const markup = draw({ state: ready([recommended]), initialTab: 'mine', onImportFolder: doNothing, onOpenAgents: doNothing })
    expect(markup).toContain('暂无插件')
    expect(markup).toContain('aria-label="去添加插件或外部服务（MCP）"')
    // 没有推荐的技能，没有那一页可以去。
    expect(markup).not.toContain('aria-label="去添加技能"')
    expect(markup).toContain('暂无技能，可点右上角“自定义”添加')
    expect(draw({ state: ready([]), onImportFolder: doNothing })).toContain('暂无插件或外部服务（MCP），可点右上角“自定义”添加')
  })

  it('sends someone without any tool to where tools are installed', () => {
    const markup = draw({ state: ready([]), onOpenAgents: doNothing })
    expect(markup).toContain('安装 Codex 等工具后可添加')
    expect(markup).toContain('去安装')
  })

  it('keeps the whole description within reach of a card that cuts it short', () => {
    const summary = '把周报里的数字做成表格，并写出每一项跟上周相比的变化。'.repeat(4)
    expect(draw({ state: ready([{ ...sampleSkills[0], summary }]) })).toContain(`title="${summary}"`)
  })

  it('labels a saved connection as view only when its tool is absent', () => {
    const connection = {
      ...samplePlugins[0], listed: false, name: 'shop', summary: '您自己添加的外部服务（MCP）',
      installs: [{ id: 'x', toolName: 'Codex', enabled: true, canToggle: false, canRemove: false, note: '未安装' }],
    }
    const markup = draw({ state: ready([connection]), initialTab: 'mine' })
    expect(markup).toContain('<h2>插件和外部服务（MCP）</h2>')
    expect(markup).toContain('您自己添加的外部服务（MCP）')
    expect(markup).toContain('仅查看')
    expect(markup).not.toContain('工具自带')
    expect(markup).not.toContain('role="switch"')
  })

  it('does not draw a switch for something that comes with the tool', () => {
    const builtin = { ...sampleSkills[0], listed: false, installs: [{ id: 'x', toolName: 'Codex', enabled: true, canToggle: false, canRemove: false }] }
    const markup = draw({ state: ready([builtin]) })
    expect(markup).toContain('工具自带')
    expect(markup).not.toContain('role="switch"')
  })

  it('disables the retry button while rereading and leaves the current list visible', () => {
    const state = ready([samplePlugins[0]], ['Codex 的插件没有读全'])
    const pending = draw({ state: { ...state, refreshing: true } })
    expect(pending).toContain(samplePlugins[0].name)
    expect(pending).toContain('Codex 的插件没有读全')
    const button = pending.match(/<button[^>]*>正在读取<\/button>/)?.[0]
    expect(button).toContain('disabled')
    expect(button).toContain('aria-busy="true"')
    expect(draw({ state })).toMatch(/<button[^>]*>重新读取<\/button>/)
  })

  it('says which tools could not be read instead of pretending nothing is there', () => {
    expect(draw({ state: ready([], ['暂时读不到 Codex 的插件，请稍后重试。']) })).toContain('暂时读不到 Codex 的插件')
    const failed = draw({ state: { status: 'failed', message: '暂时读不到技能插件' } })
    expect(failed).toContain('重新读取')
    expect(failed).not.toContain('暂无插件')
    expect(draw({ state: { status: 'loading' } })).not.toContain('暂无插件')
  })
})
