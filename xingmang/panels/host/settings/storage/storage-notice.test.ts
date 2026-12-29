import { describe, expect, it } from 'vitest'
import { STORAGE_FOLDER_STATES, type StorageSnapshot } from '../../../../core/storage-contract'
import { describeStorageNotice } from './StorageNotice'

const ready: StorageSnapshot = {
  sessionRevision: 1, state: 'ready', displayLocation: 'D 盘 · 星芒AI素材', createdByDefault: false, missingWorks: 0, earlierFolder: null, progress: null, lastMove: null,
  waitingWorks: 0, needsReviewWorks: 0,
}

describe('storage notice', () => {
  it('speaks up only when there is something the customer has to know', () => {
    expect(STORAGE_FOLDER_STATES.filter((state) => describeStorageNotice({ ...ready, state }))).toEqual(['check-failed', 'missing', 'unavailable', 'move-paused'])
    expect(describeStorageNotice({ ...ready, createdByDefault: true })).toEqual({ text: '作品将保存在 D 盘 · 星芒AI素材', actionLabel: '更换' })
  })

  it('points at the folder of an earlier installation instead of asking for a new one', () => {
    const earlierFolder = { foundId: 'a', displayLocation: 'D 盘 · 星芒AI素材', works: 3, boards: 0, missingWorks: 0 }
    expect(describeStorageNotice({ ...ready, state: 'missing', earlierFolder })?.text).toBe('找到以前的素材文件夹')
  })
})
