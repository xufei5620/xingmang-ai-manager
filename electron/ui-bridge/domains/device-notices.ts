import type { DeviceNoticesDomainService } from '../core/device-notices-contract'
import { defineUiDomain } from './define'

export const deviceNoticesDomain = defineUiDomain<DeviceNoticesDomainService>()({
  id: 'deviceNotices',
  events: 'device',
  methods: {
    getNotices: { log: 'quiet-success', login: 'optional', input: 'none' },
    restartComputer: { log: 'normal', login: 'optional', input: 'none' },
  },
})
