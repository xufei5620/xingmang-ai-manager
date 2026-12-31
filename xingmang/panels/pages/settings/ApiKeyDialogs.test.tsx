import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { findKeyNameProblem, KeyQuotaDialog, readKeyQuota } from './ApiKeyDialogs'

vi.mock('../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

const current = { unit: 500_000, historical: false }
const historical = { unit: 1, historical: true }

describe('new API key names', () => {
  it('counts the trimmed name in UTF-8 bytes on the current site', () => {
    for (const name of ['a'.repeat(50), '星'.repeat(16) + 'ab', '🌟'.repeat(12) + 'é']) {
      expect(findKeyNameProblem(` ${name} `, [], false)).toBeUndefined()
      expect(findKeyNameProblem(name + '1', [], false)).toContain('中文最多 16 个字，英文和数字最多 50 个')
    }
    expect(findKeyNameProblem('星'.repeat(17), [], false)).toContain('名称过长')
  })

  it('keeps the historical limit of 100 UTF-16 units instead of counting bytes', () => {
    for (const name of ['星'.repeat(100), '🌟'.repeat(50)]) {
      expect(findKeyNameProblem(` ${name} `, [], true)).toBeUndefined()
      expect(findKeyNameProblem(name + '1', [], true)).toContain('100')
    }
  })

  it('still rejects blank and duplicate names on both sites', () => {
    for (const historical of [true, false]) {
      expect(findKeyNameProblem('  ', [], historical)).toBe('请输入名称')
      expect(findKeyNameProblem(' 编辑器 ', ['编辑器'], historical)).toBe('名称已存在')
    }
  })

  it('allows names shared by both sites while the account rules load', () => {
    expect(findKeyNameProblem('星'.repeat(16) + 'ab', [])).toBeUndefined()
    expect(findKeyNameProblem('星'.repeat(17), [])).toContain('暂未读到')
    expect(findKeyNameProblem('a'.repeat(101), [])).toContain('名称过长')
  })
})

describe('API key quota entry', () => {
  it('uses the current ratio and checks the rounded quota before submitting', () => {
    expect(readKeyQuota('limited', '0.000001', current)).toEqual({ unlimited: false, remainingAmount: 0.000001 })
    expect(readKeyQuota('limited', '0.0000009999999999999999', current)).toBeNull()
    expect(readKeyQuota('limited', '.005', { unit: 100, historical: false })?.remainingAmount).toBe(0.005)
    expect(readKeyQuota('limited', '0.0049', { unit: 100, historical: false })).toBeNull()
    expect(readKeyQuota('limited', '18014398510', current)).toBeNull()
    expect(readKeyQuota('limited', '1000000000', current)?.remainingAmount).toBe(1_000_000_000)
    expect(readKeyQuota('limited', '1000000001', current)).toBeNull()
    for (const unit of [null, 0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(readKeyQuota('limited', '1', { unit, historical: false })).toBeNull()
    }
  })

  it('checks historical precision and the exact total including usage', () => {
    expect(readKeyQuota('limited', '0.00000001', historical, 0)?.remainingAmount).toBe(1e-8)
    expect(readKeyQuota('limited', ' 000.20000000 ', historical, 0.1)?.remainingAmount).toBe(0.2)
    expect(readKeyQuota('limited', '.1', historical, 999_999_999_999)?.remainingAmount).toBe(0.1)
    expect(readKeyQuota('limited', '1', historical, 999_999_999_999)).toBeNull()
    expect(readKeyQuota('limited', '0.00000001', historical, 999_999_999_999)).toBeNull()
    expect(readKeyQuota('limited', '0.123456789', historical, 0)).toBeNull()
    for (const used of [null, undefined, -1, NaN, Infinity, 1e-9]) {
      expect(readKeyQuota('limited', '2', historical, used)).toBeNull()
    }
  })

  it('never silently changes the entered decimal or infers unlimited from a missing amount', () => {
    expect(readKeyQuota('limited', '1.00000000000000001', historical, 0)).toBeNull()
    expect(readKeyQuota('limited', '0.0000009999999999999999999999', current)).toBeNull()
    expect(readKeyQuota('limited', '', historical, 0)).toBeNull()
    expect(readKeyQuota('unlimited', '', historical, null)).toEqual({ unlimited: true, remainingAmount: null })
    expect(readKeyQuota('unlimited', '-', { unit: null, historical: false })).toEqual({ unlimited: true, remainingAmount: null })
    expect(readKeyQuota('limited', ' 0002. ', current)?.remainingAmount).toBe(2)
  })

  it('explains site limits at the field before the customer saves', () => {
    function draw(rules: { unit: number | null; historical: boolean }, usedAmount?: number | null) {
      return renderToStaticMarkup(<KeyQuotaDialog name="工具" current="不限额" rules={rules} usedAmount={usedAmount} onSave={vi.fn()} onClose={vi.fn()} />)
    }
    const available = draw(current)
    expect(available).toContain('新的剩余额度（美元）')
    expect(available).toContain('例如 2.50')
    expect(available).toContain('请输入这把 API Key 还能用多少美元')
    const unavailable = draw({ unit: null, historical: false })
    expect(unavailable).toContain('暂时无法读取额度设置，请刷新列表后重试')
    expect(available + unavailable).not.toMatch(/换算|四舍五入|整数额度/)
    expect(draw(historical, 0)).toContain('8 位小数')
    expect(draw(historical, null)).toContain('未读到已用金额')
  })
})
