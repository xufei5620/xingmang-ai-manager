import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { usageFilterFields } from '../../registry/business'
import { formatUsageBarTooltip, splitUsageFilterFields, usageTooltipPlacement } from './AccountUsage'
import { CopyActionButton } from './CopyActionButton'

describe('renderer-v2 AccountUsage chart tooltip & advanced filters', () => {
  it('separates everyday filters from operations troubleshooting fields (G-P1-14)', () => {
    const { common, advanced } = splitUsageFilterFields(usageFilterFields)
    expect(common.map((field) => field.key)).toEqual(['start', 'end', 'modelName', 'tokenName'])
    expect(advanced.map((field) => field.key)).toEqual(['group', 'type', 'requestId', 'upstreamRequestId'])
  })

  it('formats bar hover tooltip with date, cost and optional call count', () => {
    expect(formatUsageBarTooltip({ title: '10月15日 周四', count: 12 }, 3.45)).toEqual({
      title: '10月15日 周四',
      amount: '$3.45',
      countText: '12 次请求',
    })
    expect(formatUsageBarTooltip({ title: '10月15日 8 点' }, 0.0032)).toEqual({
      title: '10月15日 8 点',
      amount: '$0.0032',
      countText: null,
    })
  })

  it('places chart tooltip cleanly above bar tops with left/right edge avoidance', () => {
    expect(usageTooltipPlacement(0, 7, 0)).toEqual({ edge: 'left', bottomPx: 36 })
    expect(usageTooltipPlacement(1, 7, 50)).toEqual({ edge: 'near-left', bottomPx: 117 })
    expect(usageTooltipPlacement(3, 7, 83.33)).toEqual({ edge: 'center', bottomPx: 171 })
    expect(usageTooltipPlacement(5, 7, 83.33)).toEqual({ edge: 'near-right', bottomPx: 171 })
    expect(usageTooltipPlacement(6, 7, 100)).toEqual({ edge: 'right', bottomPx: 198 })
  })

  it('renders locked-width copy action buttons with accessible labels SSR-safely', () => {
    const labelled = renderToStaticMarkup(
      <CopyActionButton label="复制邀请链接" onCopy={() => true} testId="copy-link" />,
    )
    expect(labelled).toContain('data-testid="copy-link"')
    expect(labelled).toContain('aria-label="复制邀请链接"')
    expect(labelled).toContain('v2-copy-swap')
    expect(labelled).toContain('已复制')

    const iconOnly = renderToStaticMarkup(
      <CopyActionButton ariaLabel="复制密钥" size="xs" variant="ghost" onCopy={() => true} />,
    )
    expect(iconOnly).toContain('aria-label="复制密钥"')
    expect(iconOnly).toContain('is-icon-only')
  })
})
