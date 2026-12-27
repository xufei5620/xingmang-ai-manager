import type { StorageDomainService } from '../core/storage-contract'
import { optionalBoolean, requireIdentifier, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

export const storageDomain = defineUiDomain<StorageDomainService>()({
  id: 'storage',
  events: 'account',
  methods: {
    getState: { log: 'quiet-success', input: 'none' },
    recheck: { log: 'normal', input: 'none' },
    listPlaces: { log: 'quiet-success', input: 'none' },
    browseForPlace: { log: 'normal', input: 'none' },
    chooseFolder: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['placeId', 'syncedConfirmed', 'lostConfirmed', 'changedConfirmed'], '素材文件夹')
        return {
          placeId: requireIdentifier(input.placeId, '素材文件夹'),
          syncedConfirmed: optionalBoolean(input.syncedConfirmed, '同步确认'),
          lostConfirmed: optionalBoolean(input.lostConfirmed, '换新位置确认'),
          changedConfirmed: optionalBoolean(input.changedConfirmed, '作品改动确认'),
        }
      },
    },
    continueMove: { log: 'normal', input: 'none' },
    cancelMove: { log: 'normal', input: 'none' },
    browseForExistingFolder: { log: 'normal', input: 'none' },
    useExistingFolder: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['foundId'], '素材文件夹')
        return { foundId: requireIdentifier(input.foundId, '素材文件夹') }
      },
    },
    measureOlderCopies: { log: 'quiet-success', input: 'none' },
    removeOlderCopies: { log: 'normal', input: 'none' },
    openFolder: { log: 'normal', input: 'none' },
  },
})
