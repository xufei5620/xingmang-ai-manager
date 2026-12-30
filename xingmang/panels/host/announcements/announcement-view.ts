import type { AnnouncementDetail, AnnouncementSummary } from '../../../core/announcements-contract'
import type { Announcement } from '../../app/AnnouncementDialog'

/** 弹窗标题每行放得下的字数，标题不会自己换行。 */
const titleLineLength = 9
const maximumTitleLines = 4

function splitPhrase(phrase: string): string[] {
  const lines: string[] = []
  for (const part of phrase.split(/(?<=[，。！？：；,!?:;])|\s+/).filter(Boolean)) {
    const last = lines.at(-1)
    const gap = last !== undefined && /[a-z0-9]$/i.test(last) && /^[a-z0-9]/i.test(part) ? ' ' : ''
    if (last !== undefined && [...last, ...gap, ...part].length <= titleLineLength) {
      lines[lines.length - 1] = `${last}${gap}${part}`
      continue
    }
    const characters = [...part]
    for (let index = 0; index < characters.length; index += titleLineLength) {
      lines.push(characters.slice(index, index + titleLineLength).join(''))
    }
  }
  return lines
}

/** 竖线、间隔号两边各占一行；一段里再按标点、空格凑行，还是太长的按字数断。 */
export function splitAnnouncementTitle(title: string): string[] {
  const lines = title.split(/[｜|·]/).flatMap(splitPhrase)
  if (lines.length > maximumTitleLines) return [...lines.slice(0, maximumTitleLines - 1), `${lines[maximumTitleLines - 1]}…`]
  return lines.length > 0 ? lines : ['公告']
}

export function formatAnnouncementDate(publishedAt: string | null): string {
  const date = publishedAt ? new Date(publishedAt) : null
  if (!date || !Number.isFinite(date.getTime())) return '公告'
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

export interface AnnouncementView {
  readonly dialog: Announcement
  /** 主按钮除了关掉弹窗，还要去充值。 */
  readonly opensRecharge: boolean
}

export function hasAnnouncementEnded(item: AnnouncementSummary, now: number): boolean {
  return item.ended === true || (item.endsAt !== null && Date.parse(item.endsAt) <= now)
}

export function buildAnnouncementView(detail: AnnouncementDetail, fallbackImageUrl: string, canRecharge: boolean, now = Date.now()): AnnouncementView {
  const { announcement, sections, image } = detail
  const opensRecharge = announcement.kind === 'recharge' && canRecharge && !hasAnnouncementEnded(announcement, now)
  const title = splitAnnouncementTitle(announcement.title)
  return {
    opensRecharge,
    dialog: {
      dateLabel: formatAnnouncementDate(announcement.publishedAt),
      title,
      sections: sections.map(({ title, text }) => ({ title: title ?? '', text })),
      imageUrl: image?.url ?? fallbackImageUrl,
      // 通用图上写标题的第一行，整句会超出图；公告自带的图本来就有字，不再盖一层。
      imageTitle: image ? '' : title[0] ?? '',
      actionLabel: opensRecharge ? '去充值' : '知道了',
    },
  }
}
