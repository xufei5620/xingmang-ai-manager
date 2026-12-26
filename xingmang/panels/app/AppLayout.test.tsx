import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { mostUrgent } from '../ui/marks'
import { AppLayout, ColumnFolder, ColumnSection } from './AppLayout'
import { PageHeader } from './PageHeader'

function doNothing() {}

describe('app layout', () => {
  it('takes the name and tile from the sidebar entry, and says where the back button leads', () => {
    const html = renderToStaticMarkup(<AppLayout appId="group-chat" back={{ label: '应用中心', shortcut: 'Alt ←', onBack: doNothing }} column={null}>内容</AppLayout>)
    expect(html).toContain('<b>AI 群聊</b>')
    expect(html).toContain('title="返回应用中心  Alt ←" aria-label="返回应用中心"')
  })

  it('shows what is going on inside a section only while it is folded, and keeps the folded content out of reach', () => {
    const folded = renderToStaticMarkup(<ColumnSection title="我的项目" open={false} status="waiting" onToggle={doNothing} onCollapseAll={doNothing}>里面</ColumnSection>)
    expect(folded).toContain('aria-label="待确认"')
    expect(folded).toContain('data-open="false" inert=""')
    expect(folded).not.toContain('收起全部')
    const open = renderToStaticMarkup(<ColumnSection title="我的项目" open status="waiting" onToggle={doNothing} onCollapseAll={doNothing}>里面</ColumnSection>)
    expect(open).not.toContain('待确认')
    expect(open).toContain('aria-label="收起全部我的项目"')
  })

  it('gives a folder one stop on the keyboard unless its name opens something else', () => {
    const folder = (onOpen?: () => void) => renderToStaticMarkup(<ColumnFolder name="花店" icon="flower" background="#fff" open={false} onToggle={doNothing} onOpen={onOpen}>里面</ColumnFolder>)
    expect(folder()).toContain('tabindex="-1" aria-hidden="true"')
    expect(folder(doNothing)).toContain('aria-expanded="false" aria-label="展开 花店"')
    expect(folder(doNothing)).not.toContain('tabindex')
  })

  it('puts what needs the customer before failures, and failures before running work', () => {
    expect(mostUrgent([undefined, 'running', 'failed', 'waiting'])).toBe('waiting')
    expect(mostUrgent(['running', 'failed'])).toBe('failed')
    expect(mostUrgent([undefined])).toBeUndefined()
  })
})

describe('page header', () => {
  it('only has a back button when it is told where to go back to', () => {
    expect(renderToStaticMarkup(<PageHeader title="历史对话" />)).not.toContain('返回')
    expect(renderToStaticMarkup(<PageHeader title="合并订单" back={{ label: 'Bot', onBack: doNothing }} />)).toContain('aria-label="返回 Bot"')
  })
})
