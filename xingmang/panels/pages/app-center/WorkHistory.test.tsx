import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { WorkHistoryItem, WorkHistoryPage } from '../../../core/works-contract'
import { AppCenterPage } from './AppCenterPage'
import type { AppCenterPageProps, WorkHistoryProps } from './types'

vi.mock('../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

function doNothing() {}
function succeed() {
  return { ok: true } as const
}

const conversation: WorkHistoryItem = { id: 'legacy-1', kind: 'conversation', title: '六月的计划', preview: '第一天', state: 'ready' }
const page: WorkHistoryPage = {
  section: 'conversation', counts: { conversation: 41, media: 2, canvas: 1, studio: 1 },
  items: [conversation], total: 41, offset: 40, limit: 20,
}
const history: WorkHistoryProps = {
  page, query: '', busy: false,
  onList: doNothing, onOpen: doNothing, onClose: doNothing, onCopy: doNothing, onContinue: doNothing,
}

function render(change: Partial<WorkHistoryProps> = {}, works: AppCenterPageProps['works'] = { status: 'ready', data: { added: [], recent: [] } }) {
  return renderToStaticMarkup(
    <AppCenterPage
      sessionRevision={1}
      apps={{ status: 'ready', data: [] }}
      works={works}
      history={{ ...history, ...change }}
      onReloadApps={doNothing}
      onOpenApp={doNothing}
      onOpenWork={doNothing}
      onSetInMyApps={succeed}
      onSetWorkInSidebar={succeed}
      onAddWork={succeed}
      onRemoveWork={succeed}
      onNotify={doNothing}
    />,
  )
}

describe('work history in the app center', () => {
  it('keeps old content inside My Works even without a recent work or when the current list fails', () => {
    const html = render()
    expect(html).toMatch(/<section aria-label="我的作品">.*<section [^>]*aria-label="以前的内容"/)
    for (const label of ['对话', '图片和视频', '画布', '剪辑']) expect(html).toContain('aria-label="' + label + '"')
    expect(html).toContain('aria-label="查看六月的计划"')
    expect(html).not.toContain('添加作品')
    const failed = render({}, { status: 'failed' })
    expect(failed).toContain('作品读取失败')
    expect(failed).toContain('以前的内容')
  })

  it('hides a completely empty archive but keeps a search with no matches editable', () => {
    const empty = { ...page, items: [], total: 0, offset: 0 }
    expect(render({ page: { ...empty, counts: { conversation: 0, media: 0, canvas: 0, studio: 0 } } })).not.toContain('以前的内容')
    const html = render({ page: empty, query: '十二月' })
    expect(html).toContain('没有找到')
    expect(html).toContain('value="十二月"')
    expect(html).toContain('aria-label="按名字搜索"')
    expect(html).toMatch(/<input [^>]*maxlength="128"/i)
    expect(html).not.toContain('下一页')
  })

  it('allows typing during a read and offers to retry a failed list without opening stale results', () => {
    const busy = render({ busy: true, query: '六月' })
    expect(busy).toContain('正在读取')
    expect(busy).toMatch(/<input [^>]*value="六月"/)
    expect(busy).not.toMatch(/<input [^>]*(disabled|readonly)/i)
    const error = render({ error: '以前的内容暂时打不开' })
    expect(error).toContain('以前的内容暂时打不开')
    expect(error).toContain('重新读取')
    expect(error).not.toContain('查看六月的计划')
  })

  it('shows the last partial page and only enables navigation towards newer items there', () => {
    const html = render()
    expect(html).toContain('第 3 / 3 页')
    expect(html).toContain('上一页')
    expect(html).toContain('最新一页')
    expect(html).toMatch(/<button [^>]*disabled=""[^>]*>[^<]*最早一页/)
    expect(html).not.toMatch(/<button [^>]*disabled=""[^>]*>[^<]*最新一页/)
  })

  it('keeps page controls in place but blocks more page changes while a request is pending', () => {
    const html = render({ page: { ...page, offset: 20 }, busy: true })
    expect(html).toContain('正在读取以前的内容')
    expect(html).toContain('aria-label="下一页"')
    expect(html.match(/aria-disabled="true"/g)).toHaveLength(4)
    expect(html).not.toContain('查看六月的计划')
  })

  it('keeps adding a current work available alongside an empty history category', () => {
    const works = { status: 'ready', data: { added: [], recent: [{ id: 'latest', title: '新图', icon: 'image', finished: true }] } } as const
    const html = render({ page: { ...page, counts: { ...page.counts, conversation: 0 }, total: 0, offset: 0, items: [] } }, works)
    expect(html).toContain('添加作品')
    expect(html).toContain('以前的内容')
    expect(html).toContain('这一类还没有内容')
    expect(html).not.toContain('没有找到')
  })

  it('opens ready media through the host and keeps unreadable entries as non-interactive placeholders', () => {
    const items: WorkHistoryItem[] = [
      { ...conversation, id: '1', kind: 'image', title: '封面', preview: '<img src="broken">' },
      { ...conversation, id: '2', kind: 'video', title: '片头' },
      { ...conversation, id: '3', kind: 'image', title: '损坏的图', state: 'damaged' },
      { ...conversation, id: '4', kind: 'video', title: '丢失的视频', state: 'missing' },
      { ...conversation, id: '5', kind: 'image', title: '没接上的图', state: 'offline' },
    ]
    const html = render({ page: { ...page, section: 'media', items, offset: 0, total: items.length } })
    expect(html).toContain('查看封面')
    expect(html).toContain('查看片头')
    expect(html).toContain('这一件现在读不出来')
    expect(html).toContain('找不到原文件，可能移走或删除了')
    expect(html).toContain('素材文件夹的硬盘没有接上，接好后再来看')
    expect(html).not.toMatch(/原文件还在|查看损坏的图|查看丢失的视频|查看没接上的图|<img |<video /)
  })

  it('displays the full conversation as plain text and explains what continuing does', () => {
    const html = render({ detail: { item: conversation, text: '开头\n<script>不能执行</script>\n最后一句' } })
    expect(html).toContain('开头\n&lt;script&gt;不能执行&lt;/script&gt;\n最后一句')
    expect(html).toContain('复制文字')
    expect(html).toContain('接着聊')
    expect(html).toContain('不会自动发送')
    expect(html).toContain('关闭')
  })

  it.each([['phrases', '常用的话'], ['prompts', '画布提示词']] as const)('lets saved %s be copied but never continued as a conversation', (kind, title) => {
    const item = { ...conversation, kind, title }
    const html = render({ detail: { item, text: '每次都用中文回答' } })
    expect(html).toContain('每次都用中文回答')
    expect(html).toContain('复制文字')
    expect(html).not.toContain('接着聊')
    expect(render({ detail: { item, failed: true } })).not.toContain('复制文字')
  })

  it.each(['canvas', 'studio'] as const)('keeps %s details read-only', (kind) => {
    const html = render({ detail: { item: { ...conversation, kind }, text: '保留的项目说明' } })
    expect(html).toContain('保留的项目说明')
    expect(html).toContain('关闭')
    expect(html).not.toMatch(/接着聊|复制文字|<textarea/)
  })

  it('keeps a detail dismissible while it loads and offers a retry after failure', () => {
    const loading = render({ detail: { item: conversation } })
    expect(loading).toContain('正在读取')
    expect(loading).toContain('关闭')
    expect(loading).not.toContain('接着聊')
    const failed = render({ detail: { item: conversation, failed: true } })
    expect(failed).toContain('这一件现在读不出来，请重新读取')
    expect(failed).toContain('重新读取')
    expect(failed).toContain('关闭')
    expect(failed).not.toContain('复制文字')
  })
})
