import { describe, expect, it } from 'vitest'
import { describeCleanup, toStorageUsage } from './DataSettings'

describe('storage cleanup notice', () => {
  it.each([
    [1, '不到 1 MB'],
    [512 * 1024, '不到 1 MB'],
    [1024 ** 2, '1 MB'],
    [0, undefined],
    [null, undefined],
  ] as const)('offers cleanup for any positive amount after refreshing the usage (%s bytes)', (bytes, expected) => {
    const usage = toStorageUsage({ parts: [{ part: 'reclaimable', bytes }] })
    expect(usage.reclaimableLabel).toBe(expected)
    expect(usage.segments[0].sizeLabel).toBe(expected ?? (bytes === null ? '未知' : '0 MB'))
  })

  it('reports what was kept even after freeing space', () => {
    expect(describeCleanup({ freedBytes: 2 * 1024 ** 2, kept: 3 })).toBe('已清理 2 MB，另有 3 项未能清理，请稍后重试')
    expect(describeCleanup({ freedBytes: 1024 })).toBe('已清理不到 1 MB')
    expect(describeCleanup({ freedBytes: 0, kept: 2 })).toBe('有 2 项未能清理，请稍后重试')
  })

  it('never reports zero bytes as a successful cleanup', () => {
    expect(describeCleanup({ freedBytes: 0 })).toBe('暂无可清理文件')
  })
})
