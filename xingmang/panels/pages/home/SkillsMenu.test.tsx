import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SkillsMenu, type SkillMenuState } from './SkillsMenu'

const hostile = { id: 'x', name: '<img src=x onerror=alert(1)>', summary: '"><script>alert(1)</script>', icon: 'wand-sparkles', color: '#7c3aed', background: '#efe7ff' } as const
const quiet = () => undefined

function render(menu?: Partial<SkillMenuState>) {
  return renderToStaticMarkup(
    <SkillsMenu skills={[hostile]} chosenSkillIds={['x']} onSkillToggle={quiet} menu={menu && { status: 'ready', onOpen: quiet, onReload: quiet, onOpenPage: quiet, ...menu }} />,
  )
}

describe('SkillsMenu', () => {
  it('shows what the author of a skill wrote as text only', () => {
    const html = render({})
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toMatch(/<(img|script)\b/)
    expect(html).toContain('aria-checked="true"')
    expect(html).not.toContain('去技能插件')
  })

  it('lists nothing that cannot be used, and offers the way that fits', () => {
    const unavailable = render({ status: 'unavailable', message: 'DeepSeek 暂不支持使用技能，可换用 Codex', action: { label: '换用 Codex', onSelect: quiet } })
    expect(unavailable).not.toContain('menuitemcheckbox')
    for (const text of ['DeepSeek 暂不支持使用技能，可换用 Codex', '换用 Codex', '去技能插件']) expect(unavailable).toContain(text)
    const failed = render({ status: 'failed', message: '技能没有读到，请稍后重试' })
    expect(failed).toContain('重新读取')
    const loading = render({ status: 'loading', message: '正在读取技能' })
    expect(loading).not.toContain('去技能插件')
  })

  it('still lists the skills of a page that gives no state', () => {
    expect(render()).toContain('menuitemcheckbox')
  })
})
