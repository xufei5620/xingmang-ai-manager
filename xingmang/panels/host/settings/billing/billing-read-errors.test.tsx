import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { buildInvoiceOverview, buildUsageOverview } from '../../../fixtures/billing'
import { UsagePage, type UsageOverviewState } from '../../../pages/settings/usage/UsagePage'
import { defaultUsageFilter } from '../../../pages/settings/usage/usage-view'
import { createFakeBridge } from '../../fake-bridge'
import type { HostSettingsProps } from '../define'
import { useLoaded, type Loaded } from '../use-loaded'
import { InvoicesTab } from './InvoicesTab'
import { ordersSettings } from './OrdersSettings'
import { rechargeSettings } from './RechargeSettings'
import { subscriptionSettings } from './SubscriptionSettings'
import { usageSettings } from './UsageSettings'

vi.mock('../use-loaded', async (original) => ({ ...await original<typeof import('../use-loaded')>(), useLoaded: vi.fn() }))

const noop = () => undefined
const failed = { status: 'failed', message: '账号已变化，请在原账号中核对操作结果。' } as const
const { bridge } = createFakeBridge()
const props: HostSettingsProps = {
  account: bridge.account, billing: bridge.billing, readyDomains: ['payments'],
  domains: {
    ...bridge.domains.forSession(1),
    payments: { getCurrent: vi.fn(), check: vi.fn(), reopen: vi.fn(), acknowledge: vi.fn(), subscribe: vi.fn() },
  },
  dark: false, platform: 'windows', openFeatures: new Set(), showToast: noop, navigate: noop, openSection: noop,
  intent: null, runningTaskCount: 0, unsaved: { count: () => 0, save: async () => undefined },
}

function read(data: Loaded<unknown>) {
  return { data, retry: () => true, reset: noop, refresh: async () => null, refreshFailure: undefined, replace: noop, refreshAfterWrite: noop }
}

function expectFailure(html: string) {
  expect(html).toContain(failed.message)
  expect(html).toContain('重新读取')
  expect(html).not.toMatch(/立即支付|暂无订单|暂无开票记录|暂无使用记录/)
}

describe('billing read failures', () => {
  it.each([rechargeSettings, subscriptionSettings, ordersSettings, usageSettings])('keeps the customer guidance in $section', (page) => {
    vi.mocked(useLoaded).mockReturnValue(read({ status: 'loading' })).mockReturnValueOnce(read(failed))
    expectFailure(renderToStaticMarkup(page.render(props)))
  })

  it.each(['overview', 'requests'])('keeps the invoice %s failure when merging the two reads', (source) => {
    vi.mocked(useLoaded).mockReturnValue(read(source === 'requests' ? failed : { status: 'ready', value: { requests: [], nextCursor: null } }))
    const overview = source === 'overview' ? failed : { status: 'ready' as const, value: buildInvoiceOverview() }
    expectFailure(renderToStaticMarkup(
      <InvoicesTab invoice={props.domains.invoice} overview={overview} today="2026-12-23" startOrderRef={null} showOrderRef={null}
        refreshOverview={async () => null} retryOverview={noop} onShowOrders={noop} showToast={noop} />,
    ))
  })

  it.each(['overview', 'records'])('keeps the %s failure on the usage records tab', (source) => {
    const overview: UsageOverviewState = source === 'overview' ? failed : {
      status: 'ready', overview: buildUsageOverview({ from: '2026-12-17', to: '2026-12-23' }, false), recent: { requests: [] },
    }
    const records = source === 'records' ? { ...failed, known: null } : { status: 'loading' as const, known: null }
    expectFailure(renderToStaticMarkup(
      <UsagePage state={{ tab: 'records', range: { preset: 'last-7-days' }, filter: defaultUsageFilter, shareBy: 'source', expandedId: null }}
        overview={overview} records={records} sources={[]} today="2026-12-23" onStateChange={noop} onOpenRecord={noop}
        onOpenConversation={noop} onCopy={noop} onExport={noop} onRetry={noop} />,
    ))
  })
})
