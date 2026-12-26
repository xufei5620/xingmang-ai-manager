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

  it('shows only the own page when nothing is recommended', () => {
    const own = { ...sampleSkills[0], listed: false }
    const markup = draw({ state: ready([own]) })
    expect(markup).not.toContain('role="radiogroup"')
    expect(markup).toContain('暂无插件')
    expect(markup).toContain('aria-label="使用 表格处理"')
  })

  it('does not draw a switch for something that comes with the tool', () => {
    const builtin = { ...sampleSkills[0], listed: false, installs: [{ id: 'x', toolName: 'Codex', enabled: true, canToggle: false, canRemove: false }] }
    const markup = draw({ state: ready([builtin]) })
    expect(markup).toContain('工具自带')
    expect(markup).not.toContain('role="switch"')
  })

  it('says which tools could not be read instead of pretending nothing is there', () => {
    expect(draw({ state: ready([], ['暂时读不到 Codex 的插件，请稍后重试。']) })).toContain('暂时读不到 Codex 的插件')
    const failed = draw({ state: { status: 'failed', message: '暂时读不到插件和技能' } })
    expect(failed).toContain('重新读取')
    expect(failed).not.toContain('暂无插件')
    expect(draw({ state: { status: 'loading' } })).not.toContain('暂无插件')
  })
})
