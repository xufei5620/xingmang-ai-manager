import { createHash } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildAnnouncementEntries, buildAnnouncementPreview, buildAnnouncementSections, findAnnouncementImage } from './announcement-content'

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

describe('announcement content', () => {
  it('turns Markdown into titled plain-text sections without addresses', () => {
    expect(buildAnnouncementSections('开头一句。\n\n**怎么参加**\n- 打开[充值页](https://example.com/wallet)\n- 选档位\n\n## 截止时间：\n10月7日 https://example.com 结束')).toEqual([
      { title: null, text: '开头一句。' },
      { title: '怎么参加', text: '• 打开充值页\n• 选档位' },
      { title: '截止时间', text: '10月7日 结束' },
    ])
  })

  it('turns HTML into the same shape and drops scripts and styles', () => {
    expect(buildAnnouncementSections('<style>p{color:red}</style><h2>更新</h2><p>第一行<br>第二行&nbsp;&amp; 更多</p><script>alert(1)</script><ul><li>一</li><li>二</li></ul>')).toEqual([
      { title: '更新', text: '第一行\n第二行 & 更多\n\n• 一\n\n• 二' },
    ])
    expect(buildAnnouncementSections('正文<script>从这里没有收尾')).toEqual([{ title: null, text: '正文' }])
  })

  it('never leaves a tag behind, whatever the station publishes', () => {
    fc.assert(fc.property(fc.array(fc.oneof(
      fc.constantFrom('<script>', '</script>', '<img src=x onerror=1>', '<b>', '</p>', '**', '# ', '\n', '![', '](', ')', '<', '&lt;', '- '),
      fc.string({ maxLength: 12 }),
    ), { maxLength: 40 }), (parts) => {
      const source = parts.join('')
      for (const { text } of buildAnnouncementSections(source)) expect(text).not.toMatch(/<script>|<img src=x onerror=1>/)
      expect([...buildAnnouncementPreview(source)].length).toBeLessThanOrEqual(81)
    }))
  })

  it('finds the first image in either form', () => {
    expect(findAnnouncementImage('文字 ![国庆海报](https://example.com/a.png "标题")')).toEqual({ url: 'https://example.com/a.png', title: '国庆海报' })
    expect(findAnnouncementImage('<p><img alt="海报" src="https://example.com/b.png?x=1&amp;y=2"></p>')).toEqual({ url: 'https://example.com/b.png?x=1&y=2', title: '海报' })
    expect(findAnnouncementImage('没有图')).toBeNull()
  })

  it('orders the timeline newest first and keeps the undated system notice last', () => {
    const entries = buildAnnouncementEntries({
      id: 'notice-id',
      text: '**维护通知**\n今晚维护',
      bulletins: [
        { id: 'newapi-old', content: '**旧的**\n正文', extra: '', publishedAt: '2026-12-01T00:00:00Z', type: 'default' },
        { id: 'newapi-new', content: '**新的**\n正文', extra: '补充', publishedAt: '2026-12-20T00:00:00Z', type: 'ongoing' },
      ],
    })
    expect(entries.map(({ id, title }) => [id, title])).toEqual([
      ['newapi-new', '新的'], ['newapi-old', '旧的'], [`legacy-${sha('notice-id')}`, '维护通知'],
    ])
    expect(entries[0].text).toBe('正文\n\n补充')
  })

  it('uses station-owned entries instead of the merged text and keeps their read state', () => {
    expect(buildAnnouncementEntries({
      id: 'n', text: '合并版', entries: [{ id: '7', title: '标题', text: '正文', read: true, publishedAt: '2026-12-20T00:00:00Z' }],
    })).toEqual([{ id: '7', title: '标题', text: '正文', publishedAt: '2026-12-20T00:00:00Z', server: { noticeId: 'n', read: true } }])
  })

  it('splits the published collection with the same ids the classic UI remembers', () => {
    const item = (title: string, body: string) => `<details class="collection-entry"><summary class="collection-summary"><span class="collection-entry-title">${title}</span></summary><div class="collection-body">${body}</div></details>`
    const entries = buildAnnouncementEntries({
      id: 'n', text: `<div data-newapi-collection="v1">${item('第一条', '<p>甲</p>')}${item('', '<p>缺标题</p>')}${item('第二条', '<p>乙</p>')}</div>`,
    })
    expect(entries.map(({ id, title }) => [id, title])).toEqual([
      [`newapi-${sha(JSON.stringify(['第一条', '<p>甲</p>']))}`, '第一条'],
      [`newapi-${sha(JSON.stringify(['第二条', '<p>乙</p>']))}`, '第二条'],
    ])
  })
})
