import type { AnnouncementsDomainService, PromoReminderChoice } from '../core/announcements-contract'
import { requireEnumValue, requirePlainObject, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

const reminderChoices: ReadonlySet<PromoReminderChoice> = new Set(['today', 'never'])

export const announcementsDomain = defineUiDomain<AnnouncementsDomainService>()({
  id: 'announcements',
  events: 'account',
  methods: {
    getSnapshot: { log: 'quiet-success', input: 'none' },
    refresh: { log: 'quiet-success', input: 'none' },
    open: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['id'], '公告')
        return { id: requireSingleLineId(input.id, '公告编号') }
      },
    },
    markAllRead: { log: 'normal', input: 'none' },
    setPromoReminder: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['id', 'choice'], '活动提醒')
        return {
          id: requireSingleLineId(input.id, '公告编号'),
          choice: requireEnumValue(input.choice, reminderChoices, '活动提醒'),
        }
      },
    },
  },
})
