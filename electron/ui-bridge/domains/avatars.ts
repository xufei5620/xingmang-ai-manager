import { parseAvatar, savedAccountIdPattern } from '../../adapters/account-avatar'
import type { AvatarDomainService } from '../core/avatar-contract'
import { fail, requireBoundedStringArray, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

const maximumSavedAccounts = 16
const maximumLegacyEntries = 64
const maximumLegacyKeyLength = 512
const maximumLegacyValueLength = 512 * 1024 + 256

function requireSavedAccountId(value: unknown): string {
  if (typeof value !== 'string' || !savedAccountIdPattern.test(value)) fail('账号编号格式错误')
  return value
}

function requireLegacyText(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum) fail('旧头像格式错误')
  return value
}

export const avatarsDomain = defineUiDomain<AvatarDomainService>()({
  id: 'avatars',
  events: 'account',
  methods: {
    getAvatar: { log: 'quiet-success', input: 'none' },
    setAvatar: { log: 'normal', input: (value) => parseAvatar(value) ?? fail('头像格式错误') },
    listSavedAvatars: {
      log: 'quiet-success',
      input(value) {
        const input = requirePlainObject(value, ['savedAccountIds'], '头像列表')
        return { savedAccountIds: requireBoundedStringArray(input.savedAccountIds, '账号列表', maximumSavedAccounts, requireSavedAccountId) }
      },
    },
    importLegacyAvatars: {
      log: 'normal',
      login: 'optional',
      input(value) {
        const { entries } = requirePlainObject(value, ['entries'], '旧头像')
        if (!Array.isArray(entries) || entries.length > maximumLegacyEntries) fail('旧头像格式错误')
        return {
          entries: entries.map((entry: unknown) => {
            const { name, value: content } = requirePlainObject(entry, ['name', 'value'], '旧头像')
            return { name: requireLegacyText(name, maximumLegacyKeyLength), value: requireLegacyText(content, maximumLegacyValueLength) }
          }),
        }
      },
    },
  },
})
