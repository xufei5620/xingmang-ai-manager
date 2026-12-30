import { describe, expect, it } from 'vitest'
import { STORAGE_FOLDER_STATES, type StorageSnapshot } from '../../../../core/storage-contract'
import { describeStorageNotice } from './StorageNotice'

const ready: StorageSnapshot = {
  sessionRevision: 1, state: 'ready', displayLocation: 'D 盘 · 星芒AI素材', createdByDefault: false, missingWorks: 0, earlierFolder: null, progress: null, lastMove: null,
  waitingWorks: 0, needsReviewWorks: 0,
}

describe('storage notice', () => {
  it('offers the recovered works before a default folder notice and only counts completed recoveries', () => {
    const recovered = { ...ready, recoveredWorks: 2 }
    const notice = { text: '找回了 2 件以前的作品', actionLabel: '查看' }
    expect(describeStorageNotice(recovered)).toEqual(notice)
    expect(describeStorageNotice({ ...recovered, createdByDefault: true })).toEqual(notice)
    for (const count of [0, -1, 0.5, NaN]) {
      expect(describeStorageNotice({ ...ready, recoveredWorks: count, waitingWorks: 5, needsReviewWorks: 3 })).toBeNull()
    }
    expect(describeStorageNotice({ ...recovered, state: 'unavailable' })?.text).toContain('未找到素材文件夹')
  })

  it('speaks up only when there is something the customer has to know', () => {
    expect(STORAGE_FOLDER_STATES.filter((state) => describeStorageNotice({ ...ready, state }))).toEqual(['check-failed', 'missing', 'unavailable', 'move-paused'])
    expect(describeStorageNotice({ ...ready, createdByDefault: true })).toEqual({ text: '作品将保存在 D 盘 · 星芒AI素材', actionLabel: '更换' })
  })

  it('points at the folder of an earlier installation instead of asking for a new one', () => {
    const earlierFolder = { foundId: 'a', displayLocation: 'D 盘 · 星芒AI素材', works: 3, boards: 0, missingWorks: 0 }
    expect(describeStorageNotice({ ...ready, state: 'missing', earlierFolder })?.text).toBe('找到以前的素材文件夹')
  })
})
