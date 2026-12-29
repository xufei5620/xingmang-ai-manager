import { describe, expect, it } from 'vitest'
import type { AnnouncementDetail } from '../../../core/announcements-contract'
import { buildAnnouncementView, formatAnnouncementDate, splitAnnouncementTitle } from './announcement-view'

function detail(kind: 'announcement' | 'recharge', image: AnnouncementDetail['image'] = null): AnnouncementDetail {
  return {
    announcement: { id: 'a', kind, title: '标题', preview: '', publishedAt: null, endsAt: null, unread: false, muted: false },
    sections: [{ title: null, text: '正文' }],
    image,
  }
}

describe('announcement view', () => {
  it('breaks long titles into lines that fit the dialog', () => {
    expect(splitAnnouncementTitle('国庆礼遇 · 中秋同庆｜充值满赠')).toEqual(['国庆礼遇', '中秋同庆', '充值满赠'])
    expect(splitAnnouncementTitle('星芒 AI 1.0')).toEqual(['星芒AI 1.0'])
    const lines = splitAnnouncementTitle('一二三四五六七八九十'.repeat(8))
    expect(lines).toHaveLength(4)
    expect(lines.every((line) => [...line].length <= 10)).toBe(true)
    expect(splitAnnouncementTitle(' ')).toEqual(['公告'])
  })

  it('offers recharge only for a recharge promo while the page is open', () => {
    expect(buildAnnouncementView(detail('recharge'), 'default.webp', true)).toMatchObject({ opensRecharge: true, dialog: { actionLabel: '去充值', imageUrl: 'default.webp', imageTitle: splitAnnouncementTitle(detail('recharge').announcement.title)[0] } })
    expect(buildAnnouncementView(detail('recharge'), 'default.webp', false)).toMatchObject({ opensRecharge: false, dialog: { actionLabel: '知道了' } })
    expect(buildAnnouncementView(detail('announcement', { url: 'data:image/png;base64,AA', title: '海报' }), 'default.webp', true).dialog)
      .toMatchObject({ actionLabel: '知道了', imageUrl: 'data:image/png;base64,AA', imageTitle: '', sections: [{ title: '', text: '正文' }] })
  })

  it('leaves out a date it cannot read', () => {
    expect(formatAnnouncementDate(null)).toBe('公告')
    expect(formatAnnouncementDate('not a date')).toBe('公告')
    expect(formatAnnouncementDate('2026-12-26T04:00:00Z')).toBe('2026年12月26日')
  })

  it('does not offer recharge from a stale detail with an explicit deadline or an ended flag', () => {
    const sale = detail('recharge')
    for (const change of [{ endsAt: '2001-01-01T00:00:00Z' }, { ended: true }] as const) {
      const announcement = { ...sale.announcement, ...change }
      expect(buildAnnouncementView({ ...sale, announcement }, 'default.webp', true))
        .toMatchObject({ opensRecharge: false, dialog: { actionLabel: '知道了' } })
    }
  })
})
