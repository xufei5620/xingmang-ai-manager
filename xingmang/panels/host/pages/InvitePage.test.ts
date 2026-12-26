import { describe, expect, it, vi } from 'vitest'
import { requestTransfer, shareResult, toInviteSummary } from './InvitePage'

const now = new Date('2026-12-26T12:00:00+08:00')

function refused(code: 'TRANSFER_REJECTED' | 'TRANSFER_UNCERTAIN' | 'ACCOUNT_SWITCHED' | 'INVALID_INPUT', customerMessage: string) {
  return { ok: false as const, error: { code, customerMessage, retryable: false } }
}

describe('invite host page', () => {
  it('keeps the dialog open only when the transfer clearly did not happen', async () => {
    const notify = vi.fn()
    const transferReward = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { transferred: true } })
      .mockResolvedValueOnce(refused('TRANSFER_REJECTED', '没有转入'))
      .mockResolvedValueOnce(refused('TRANSFER_UNCERTAIN', '可能已经转入'))
      .mockResolvedValueOnce(refused('ACCOUNT_SWITCHED', '账号已变化'))
      .mockRejectedValueOnce(new Error('spawn EPERM'))
    const api = { transferReward }
    expect(await requestTransfer(api, { kind: 'all' }, notify)).toEqual({ status: 'done' })
    expect(await requestTransfer(api, { kind: 'all' }, notify)).toEqual({ status: 'rejected', message: '没有转入' })
    for (let index = 0; index < 3; index += 1) expect(await requestTransfer(api, { kind: 'all' }, notify)).toEqual({ status: 'done' })
    expect(notify.mock.calls.map(([text]) => text)).toEqual(['返利已转入余额', '可能已经转入', '账号已变化', '没收到结果，返利可能已经转入，请核对余额'])
    expect(transferReward).toHaveBeenCalledTimes(5)
  })

  it('says which day a friend joined and adds the year only for earlier years', () => {
    const summary = {
      accountName: '示例', balance: 1, code: 'AB12', qr: null, rebatePercent: null, invitedCount: 2, joinedSinceLastVisit: false,
      availableReward: 0, totalReward: 0, transferAllOnly: true,
      records: [
        { id: '1', account: 'a', joinedAt: '2026-12-18T12:00:00+08:00', earned: 1 },
        { id: '2', account: 'b', joinedAt: '2025-03-02T12:00:00+08:00', earned: 0 },
        { id: '3', account: 'c', joinedAt: null, earned: 0 },
      ],
    }
    expect(toInviteSummary(summary, now).records?.map(({ joinedLabel }) => joinedLabel)).toEqual(['12 月 18 日 注册', '2025 年 3 月 2 日 注册', undefined])
    expect(toInviteSummary({ ...summary, records: null }, now).records).toBeNull()
  })

  it('never shows the raw error of a failed copy or save', async () => {
    expect(await shareResult(async () => ({ ok: true }), '已复制', '失败')).toBe('已复制')
    expect(await shareResult(async () => ({ ok: false, error: { customerMessage: '没有复制成功' } }), '已复制', '失败')).toBe('没有复制成功')
    expect(await shareResult(async () => { throw new Error('EBUSY C:/x') }, '已复制', '失败')).toBe('失败')
  })
})
