import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AccountBalance, AccountSessionState } from '../../../../electron/ipc-contract'
import type { V2Bridge } from '../../types'
import { AccountOverview } from './AccountOverview'

type Profile = Awaited<ReturnType<V2Bridge['getAccountProfile']>>

const stubApi = {} as unknown as V2Bridge
const profile = {
  userId: 7,
  username: 'fixture-user',
  displayName: 'fixture-user',
  email: 'fixture@example.com',
  group: 'default',
  role: 1,
  quota: 0,
  usedQuota: 0,
  requestCount: 0,
  affCode: 'ABC123',
  affCount: 0,
  affQuota: 0,
  affHistoryQuota: 0,
  affRebateRatePercent: 10,
} as unknown as Profile
const session = {
  signedIn: true,
  restoring: false,
  siteId: 'xm',
  capabilities: {
    supportsUsage: true,
    supportsBilling: true,
    supportsSubscriptions: true,
    supportsKeyManagement: true,
    supportsSessionManagement: true,
    supportsDashboardTrends: false,
  },
} as unknown as AccountSessionState

function makeBalance(displayAmount: number): AccountBalance {
  return {
    quota: displayAmount * 500_000,
    usedQuota: 0,
    quotaPerUnit: 500_000,
    quotaDisplayType: 'USD',
    usdExchangeRate: 7.3,
    displayAmount,
  }
}

function renderOverview(displayAmount: number): string {
  const noop = () => undefined
  return renderToStaticMarkup(
    <AccountOverview
      api={stubApi}
      profile={profile}
      balance={makeBalance(displayAmount)}
      session={session}
      onNavigate={noop}
      changed={noop}
    />,
  )
}

describe('renderer-v2 AccountOverview balance AnimatedMoney', () => {
  it('renders positive, grouped, negative, negative-zero and non-finite balances SSR-safely', () => {
    expect(renderOverview(23456.78)).toMatch(/data-testid="account-balance"[^>]*><span class="xm-tabular-nums">\$23,456\.78<\/span><\/strong>/)
    expect(renderOverview(-0.03)).toMatch(/data-testid="account-balance"[^>]*><span class="xm-tabular-nums">-\$0\.03<\/span><\/strong>/)
    expect(renderOverview(-0.001)).toMatch(/data-testid="account-balance"[^>]*><span class="xm-tabular-nums">\$0\.00<\/span><\/strong>/)
    const missing = renderOverview(Number.NaN)
    expect(missing).toMatch(/data-testid="account-balance"[^>]*><span class="xm-tabular-nums">—<\/span><\/strong>/)
    expect(missing).not.toContain('NaN')
  })
})
