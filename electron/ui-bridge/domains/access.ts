import type { AccessDomainService } from '../core/access-contract'
import { fail, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

const maximumNameLength = 100
const maximumScopeLength = 128
const validDays = [30, 90, 365] as const

function requireEntryId(value: unknown): { readonly entryId: string } {
  const { entryId } = requirePlainObject(value, ['entryId'], 'API Key')
  if (typeof entryId !== 'string' || !/^[1-9]\d{0,15}$/.test(entryId) || !Number.isSafeInteger(Number(entryId))) fail('API Key 编号格式错误')
  return { entryId }
}

function requireTarget(entryId: unknown, sessionRevision: unknown) {
  const entry = requireEntryId({ entryId })
  if (typeof sessionRevision !== 'number' || !Number.isSafeInteger(sessionRevision) || sessionRevision < 0) fail('账号版本格式错误')
  return { ...entry, sessionRevision }
}

function requireLine(value: unknown, maximum: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) fail(`${label}格式错误`)
  return value.trim()
}

export const accessDomain = defineUiDomain<AccessDomainService>()({
  id: 'access',
  events: 'account',
  methods: {
    list: { log: 'quiet-success', input: 'none' },
    listModelScopes: { log: 'quiet-success', input: 'none' },
    create: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['name', 'scopeId', 'validDays'], 'API Key')
        const days = input.validDays === null ? null : validDays.find((entry) => entry === input.validDays) ?? fail('有效期格式错误')
        return {
          name: requireLine(input.name, maximumNameLength, '名称'),
          scopeId: requireLine(input.scopeId, maximumScopeLength, '可用模型'),
          validDays: days,
        }
      },
    },
    changeQuota: {
      log: 'quiet-success',
      input(value) {
        const { entryId, sessionRevision, remainingAmount, unlimited } = requirePlainObject(value, ['entryId', 'sessionRevision', 'remainingAmount', 'unlimited'], 'API Key')
        const entry = requireTarget(entryId, sessionRevision)
        if (unlimited === true && remainingAmount === null) return { ...entry, remainingAmount, unlimited }
        if (unlimited !== false || typeof remainingAmount !== 'number' || !Number.isFinite(remainingAmount) || remainingAmount <= 0 || remainingAmount > Number.MAX_SAFE_INTEGER) fail('请填写大于 0 的有效额度')
        return { ...entry, remainingAmount, unlimited }
      },
    },
    enable: { log: 'normal', input: requireEntryId },
    disable: {
      log: 'quiet-success',
      input(value) {
        const { entryId, sessionRevision } = requirePlainObject(value, ['entryId', 'sessionRevision'], 'API Key')
        return requireTarget(entryId, sessionRevision)
      },
    },
    saveGroups: {
      log: 'quiet-success',
      input(value) {
        const { local, other, stopped } = requirePlainObject(value, ['local', 'other', 'stopped'], '分组')
        if (typeof local !== 'boolean' || typeof other !== 'boolean' || typeof stopped !== 'boolean') fail('分组格式错误')
        return { local, other, stopped }
      },
    },
    remove: { log: 'normal', input: requireEntryId },
    copyContent: { log: 'quiet-success', input: requireEntryId },
    copyAddress: {
      log: 'quiet-success',
      input(value) {
        const { kind } = requirePlainObject(value, ['kind'], '接口地址')
        return kind === 'openai' || kind === 'anthropic' ? { kind } : fail('接口地址格式错误')
      },
    },
    test: { log: 'normal', input: requireEntryId },
  },
})
