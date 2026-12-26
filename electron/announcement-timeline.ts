// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

// 公告时间线怎么拆成标题和正文。经典界面和主进程（announcement-center.ts）共用这一份。

export type TimelineType = 'default' | 'ongoing' | 'success' | 'warning' | 'error'
export interface TimelineSource { id: string; content: string; extra: string; publishedAt: string; type: TimelineType }
export interface TimelineMeta { type: TimelineType; publishedAt: string; extra: string }
export interface TimelineEntry { id: string; title: string; text: string; timeline: TimelineMeta }

const maximumTimelineTitleLength = 60
/** 每个账号第一次接入时间线时，比这更早发布的只进列表、算已读，不出横条也不弹通知。 */
export const timelineFreshWindowMs = 7 * 24 * 60 * 60 * 1000

function plainTimelineLine(line: string): string {
  return line.replace(/\*\*|__/g, '').replace(/^\s*#{1,6}\s*/, '').replace(/\s+/g, ' ').trim()
}

/** 运营约定正文第一行写成 `**标题**`：拆成标题和正文；只有一行时正文仍显示完整内容。 */
export function splitTimelineContent(content: string): { title: string; body: string } {
  const lines = content.split(/\r?\n/)
  const index = lines.findIndex((line) => plainTimelineLine(line))
  if (index < 0) return { title: '公告', body: content }
  const characters = [...plainTimelineLine(lines[index])]
  const title = characters.length > maximumTimelineTitleLength ? `${characters.slice(0, maximumTimelineTitleLength).join('')}…` : characters.join('')
  const body = lines.slice(index + 1).join('\n').trim()
  return { title, body: body || content }
}

export function timelineEntries(bulletins: TimelineSource[]): TimelineEntry[] {
  return bulletins.map(({ id, content, extra, publishedAt, type }) => {
    const { title, body } = splitTimelineContent(content)
    return { id, title, text: body, timeline: { type, publishedAt, extra } }
  })
}
