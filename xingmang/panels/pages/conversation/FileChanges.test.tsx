import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatFileChangeItem } from '../../../core/chat-contract'
import { ChangeRow, DiffView } from './FileChanges'

function renderRow(change: Partial<ChatFileChangeItem>) {
  const item: ChatFileChangeItem = {
    changeId: 'entry', relativePath: '说明.md', kind: 'modified', isText: true, diffAvailable: true, outsideProjectFolder: false, ...change,
  }
  return renderToStaticMarkup(<ChangeRow item={item} diffs={{}} isSystemOpenable={(name) => name.endsWith('.md')}
    onRequestDiff={() => undefined} onOpenFile={() => undefined} onRevealFile={() => undefined} />)
}

describe('file actions in a conversation', () => {
  it('offers independent preview and file actions and prefers the host decision over the old fallback', () => {
    const json = renderRow({ relativePath: '列表.json', systemOpenable: true })
    expect(json.match(/<button /g)).toHaveLength(2)
    expect(json).toContain('aria-expanded="false"')
    expect(json).toContain('title="打开 列表.json"')
    expect(renderRow({ relativePath: '说明.md', systemOpenable: false })).toContain('在文件夹中显示')
    expect(renderRow({})).toContain('title="打开 说明.md"')
    const audio = renderRow({ relativePath: '录音.mp3', systemOpenable: true, isText: false, diffAvailable: false })
    expect(audio).toContain('title="打开 录音.mp3"')
    expect(audio).not.toContain('aria-expanded')
  })

  it('only locates scripts and shortcuts, with a preview for text when available', () => {
    const script = renderRow({ relativePath: '脚本.ps1', systemOpenable: false })
    expect(script.match(/<button /g)).toHaveLength(2)
    expect(script).toContain('在文件夹中显示')
    expect(script).not.toContain('打开')
    const shortcut = renderRow({ relativePath: '快捷方式.lnk', systemOpenable: false, isText: false, diffAvailable: false })
    expect(shortcut.match(/<button /g)).toHaveLength(1)
    expect(shortcut).toContain('在文件夹中显示')
    expect(shortcut).not.toContain('打开')
  })

  it('never makes outside or deleted files actionable, even if a preview is advertised', () => {
    for (const diffAvailable of [true, false]) {
      expect(renderRow({ outsideProjectFolder: true, diffAvailable, systemOpenable: true })).not.toContain('<button')
      expect(renderRow({ kind: 'deleted', diffAvailable, systemOpenable: true })).not.toContain('<button')
    }
  })

  it('marks an unnumbered excerpt and preserves the truncation notice', () => {
    const html = renderToStaticMarkup(<DiffView diff={{ status: 'ready', text: '-旧\n+新', truncated: true }} />)
    expect(html).toContain('片段')
    expect(html).not.toMatch(/<i>\d/)
    expect(html).toContain('仅显示开头部分')
    const patch = renderToStaticMarkup(<DiffView diff={{ status: 'ready', text: '@@ -15 +22 @@\n-旧\n+新', truncated: false }} />)
    expect(patch).not.toContain('片段')
    expect(patch).toContain('<i>15</i>')
    expect(patch).toContain('<i>22</i>')
  })

  it('explains a failed preview with the customer-facing reason and falls back when missing', () => {
    expect(renderToStaticMarkup(<DiffView diff={{ status: 'failed', customerMessage: '改动记录已不存在' }} />)).toContain('改动记录已不存在')
    expect(renderToStaticMarkup(<DiffView diff={{ status: 'failed' }} />)).toContain('改动内容读取失败')
  })
})
