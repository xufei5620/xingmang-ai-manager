import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { EmptyRecords, RecordsFailed, RecordsSkeleton } from './RecordParts'

describe('billing records', () => {
  it('marks a failed read independently of the displayed message', () => {
    for (const message of [undefined, '读取超时，请重试。', '请稍后再试']) {
      const html = renderToStaticMarkup(<RecordsFailed message={message} onRetry={() => {}} />)
      expect(html).toContain('data-records-failed="true"')
      expect(html).toContain(message ?? '暂时读不到，请稍后重试。')
      expect(html).toContain('重新读取')
    }
  })

  it('keeps an empty list and a pending read distinct from a failure', () => {
    expect(renderToStaticMarkup(<EmptyRecords title="暂无订单" />)).not.toContain('data-records-failed')
    expect(renderToStaticMarkup(<RecordsSkeleton rows={2} />)).not.toContain('data-records-failed')
  })
})
