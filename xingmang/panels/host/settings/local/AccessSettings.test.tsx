import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { UiAccessEntry } from '../../../../core/access-contract'
import { KeyQuotaDialog, readKeyQuota } from '../../../pages/settings/ApiKeyDialogs'
import { ApiKeysPage } from '../../../pages/settings/ApiKeysPage'
import { toAccessSummary } from './AccessSettings'

vi.mock('../../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

const key: UiAccessEntry = {
  entryId: 'auto', name: '自动创建', tail: '001', status: 'enabled', expiresAt: null,
  usedAmount: 3.5, remainingAmount: 2.25, unlimited: false,
}

function drawKey(changes: Partial<UiAccessEntry> = {}) {
  const summary = toAccessSummary({ ...key, ...changes })
  const unused = async () => ({ ok: false as const, message: '' })
  return renderToStaticMarkup(<ApiKeysPage keys={[summary]} expandedGroups={{ local: true, other: true, stopped: true }} modelScopes={null} onReload={vi.fn()} onCreate={unused} onDelete={unused} onCopySecret={unused} onCopyAddress={unused} onTest={unused} onEnable={unused} quota={{ sessionRevision: 1, save: unused }} />)
}

describe('API Key remaining quota', () => {
  it('checks expiration before quota even when the service reports a manual stop', () => {
    for (const changes of [
      { status: 'expired' },
      { status: 'disabled', expiresAt: '2001-01-01T00:00:00Z', remainingAmount: 0 },
    ] as const) {
      const html = drawKey(changes)
      expect(html).toContain('已到期')
      expect(html).not.toMatch(/启用 自动创建|先改额度/)
    }
  })

  it('offers quota editing instead of enabling a depleted key, including a manual stop', () => {
    for (const changes of [
      { status: 'exhausted', remainingAmount: null },
      { status: 'disabled', remainingAmount: 0 },
      { status: 'disabled', remainingAmount: -0.000002 },
    ] as const) {
      const html = drawKey(changes)
      expect(html).not.toContain('启用 自动创建')
      expect(html).toContain('先改额度')
    }
  })

  it('keeps enable available for an ordinary stop with a positive or unlimited allowance', () => {
    expect(drawKey({ status: 'disabled', remainingAmount: 0.000002 })).toContain('启用 自动创建')
    expect(drawKey({ status: 'disabled', remainingAmount: 0, unlimited: true })).toContain('启用 自动创建')
  })

  it('distinguishes an overdrawn allowance from zero even below one cent', () => {
    expect(drawKey({ remainingAmount: -2.25 })).toContain('剩余 -$2.25')
    expect(drawKey({ remainingAmount: -0.000002 })).toContain('超出额度不到 $0.01')
  })

  it('shows remaining dollars separately from usage, including for automatically created keys', () => {
    const html = drawKey()
    expect(html).toContain('自动创建')
    expect(html).toContain('已使用 $3.50')
    expect(html).toContain('剩余 $2.25')
    expect(drawKey({ remainingAmount: 0.000002 })).toContain('剩余不到 $0.01')
    expect(drawKey({ remainingAmount: 3.482716 })).toContain('剩余 $3.48')
  })

  it('distinguishes zero, unavailable and explicitly unlimited quota', () => {
    expect(drawKey({ status: 'exhausted', remainingAmount: 0 })).toContain('剩余 $0.00')
    const unknown = drawKey({ usedAmount: null, remainingAmount: null })
    expect(unknown).toContain('剩余额度未读到')
    expect(unknown).not.toContain('$0.00')
    expect(unknown).not.toContain('不限额')
    const unlimited = drawKey({ unlimited: true, remainingAmount: null })
    expect(unlimited).toContain('不限额')
    expect(unlimited).not.toContain('剩余额度未读到')
  })

  it('starts with an empty amount and never chooses unlimited for the customer', () => {
    const html = renderToStaticMarkup(<KeyQuotaDialog name={key.name} current="已使用 $3.50，不限额" onSave={vi.fn()} onClose={vi.fn()} />)
    expect(html).toContain('>改额度</h2>')
    expect(html).toContain('已使用 $3.50，不限额')
    expect(html).toMatch(/aria-checked="true" aria-label="指定金额"/)
    expect(html).toMatch(/aria-checked="false" aria-label="不限额"/)
    expect(html).toMatch(/<input[^>]*value=""/)
  })

  it('accepts only a positive decimal amount unless unlimited was explicitly chosen', () => {
    for (const invalid of ['', '   ', '0', '0.00', '-1', 'NaN', 'Infinity', '0x10', '1e3', '1,25', '9'.repeat(400)]) {
      expect(readKeyQuota('limited', invalid)).toBeNull()
    }
    expect(readKeyQuota('limited', ' 2.25 ')).toEqual({ unlimited: false, remainingAmount: 2.25 })
    expect(readKeyQuota('limited', '.5')).toEqual({ unlimited: false, remainingAmount: 0.5 })
    expect(readKeyQuota('unlimited', '2.25')).toEqual({ unlimited: true, remainingAmount: null })
  })
})
