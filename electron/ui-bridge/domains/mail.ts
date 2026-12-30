import { MAIL_LIMITS, type MailAiFamily, type MailBucket, type MailChange, type MailDomainService, type MailPrivacyCategory, type MailProviderId, type MailRef, type MailWebPage } from '../core/mail-contract'
import {
  requireBoolean, requireBoundedStringArray, requireEnumValue, requireIdentifier, requireLiteralTrue, requireNonEmptyString, requirePlainObject, requireRawSecretString, requireSafeIntInRange, UiBridgeValidationError,
} from '../validators'
import { defineUiDomain } from './define'

const providers: ReadonlySet<MailProviderId> = new Set(['qq', 'netease', 'icloud', 'gmail'])
const families: ReadonlySet<MailAiFamily> = new Set(['deepseek', 'gpt', 'claude', 'grok', 'gemini'])
const categories: ReadonlySet<MailPrivacyCategory> = new Set(['bank', 'medical', 'payroll'])
const buckets: ReadonlySet<MailBucket> = new Set(['reply', 'due', 'other'])
const commonPages: ReadonlySet<MailWebPage> = new Set(['inbox', 'credential'])
const pages: Readonly<Record<MailProviderId, ReadonlySet<MailWebPage>>> = {
  qq: commonPages,
  icloud: commonPages,
  netease: new Set([...commonPages, 'credential-126', 'credential-yeah']),
  gmail: new Set([...commonPages, 'two-step']),
}

function readRef({ reportId, mailId }: Record<string, unknown>): MailRef {
  return { reportId: requireIdentifier(reportId, '汇报编号'), mailId: requireIdentifier(mailId, '邮件编号') }
}

function readFiltered(value: unknown): Partial<Record<MailPrivacyCategory, boolean>> {
  const filtered = requirePlainObject(value, [...categories], '过滤类别')
  return Object.fromEntries(Object.entries(filtered).map(([category, isFiltered]) => [category, requireBoolean(isFiltered, '过滤开关')]))
}

function readChange(value: unknown): MailChange {
  const { kind } = requirePlainObject(value, ['kind', 'done', 'bucket', 'important', 'on'], '邮件改动')
  switch (kind) {
    case 'done': return { kind, done: requireBoolean(requirePlainObject(value, ['kind', 'done']).done, '处理状态') }
    case 'bucket': {
      const { bucket } = requirePlainObject(value, ['kind', 'bucket'])
      return { kind, bucket: bucket === null ? null : requireEnumValue(bucket, buckets, '分类') }
    }
    case 'important-sender': return { kind, important: requireBoolean(requirePlainObject(value, ['kind', 'important']).important, '重要标记') }
    case 'reminder': return { kind, on: requireBoolean(requirePlainObject(value, ['kind', 'on']).on, '提醒开关') }
    default: throw new UiBridgeValidationError('邮件改动格式错误')
  }
}

function readRequestId(value: unknown): { clientRequestId: string } {
  return { clientRequestId: requireIdentifier(requirePlainObject(value, ['clientRequestId'], '整理请求').clientRequestId, '请求编号') }
}

export const mailDomain = defineUiDomain<MailDomainService>()({
  id: 'mail',
  events: 'account',
  methods: {
    getState: {
      log: 'quiet-success',
      input(value) {
        if (value === undefined) return undefined
        const input = requirePlainObject(value, ['viewingMail', 'seenReminderId'], '邮件提醒')
        if ('viewingMail' in input) {
          return { viewingMail: requireBoolean(requirePlainObject(value, ['viewingMail']).viewingMail, '邮件页状态') }
        }
        return { seenReminderId: requireIdentifier(input.seenReminderId, '提醒编号') }
      },
    },
    connectMailbox: {
      // 授权码只在这一条里过来，成功失败都不记入参（I3）。
      log: 'secret',
      input(value) {
        const { providerId, address, credential, mailboxId } = requirePlainObject(value, ['providerId', 'address', 'credential', 'mailboxId'], '邮箱')
        return {
          providerId: requireEnumValue(providerId, providers, '邮箱类型'), address: requireNonEmptyString(address, '邮箱地址', 254), credential: requireRawSecretString(credential, '授权码', 128),
          ...(mailboxId === undefined ? {} : { mailboxId: requireIdentifier(mailboxId, '邮箱编号') }),
        }
      },
    },
    disconnectMailbox: {
      log: 'normal',
      input: (value) => ({ mailboxId: requireIdentifier(requirePlainObject(value, ['mailboxId'], '邮箱').mailboxId, '邮箱编号') }),
    },
    updateSettings: {
      log: 'secret',
      input(value) {
        const { expectedRevision, dailyTime, aiFamily, filtered, allowConfirmed, blockedKeywords } = requirePlainObject(value, ['expectedRevision', 'dailyTime', 'aiFamily', 'filtered', 'allowConfirmed', 'blockedKeywords'], '邮件设置')
        return {
          expectedRevision: requireSafeIntInRange(expectedRevision, '设置版本', 0, Number.MAX_SAFE_INTEGER),
          ...(dailyTime === undefined ? {} : { dailyTime: requireNonEmptyString(dailyTime, '时间', 5) }),
          ...(aiFamily === undefined ? {} : { aiFamily: requireEnumValue(aiFamily, families, '模型') }),
          ...(filtered === undefined ? {} : { filtered: readFiltered(filtered) }),
          ...(allowConfirmed === undefined ? {} : { allowConfirmed: requireBoundedStringArray(allowConfirmed, '已确认的类别', categories.size, (item) => requireEnumValue(item, categories, '类别')) as MailPrivacyCategory[] }),
          ...(blockedKeywords === undefined ? {} : {
            blockedKeywords: requireBoundedStringArray(blockedKeywords, '过滤关键词', MAIL_LIMITS.maxBlockedKeywords, (item) => requireNonEmptyString(item, '关键词', MAIL_LIMITS.maxKeywordLength)),
          }),
        }
      },
    },
    setSenderBlocked: {
      log: 'normal',
      input(value) {
        const { senderId, blocked } = requirePlainObject(value, ['senderId', 'blocked'], '发件人')
        return { senderId: requireIdentifier(senderId, '发件人编号'), blocked: requireBoolean(blocked, '屏蔽开关') }
      },
    },
    acceptAndStart: {
      log: 'normal',
      input(value) {
        const { clientRequestId, aiFamily } = requirePlainObject(value, ['clientRequestId', 'aiFamily'], '同意并开始')
        return { clientRequestId: requireIdentifier(clientRequestId, '请求编号'), aiFamily: requireEnumValue(aiFamily, families, '模型') }
      },
    },
    runNow: { log: 'normal', input: readRequestId },
    rerun: {
      log: 'normal',
      input(value) {
        const { reportId, aiFamily, clientRequestId, switchConfirmed } = requirePlainObject(value, ['reportId', 'aiFamily', 'clientRequestId', 'switchConfirmed'], '重新分析')
        return {
          reportId: requireIdentifier(reportId, '汇报编号'), aiFamily: requireEnumValue(aiFamily, families, '模型'), clientRequestId: requireIdentifier(clientRequestId, '请求编号'),
          ...(requireLiteralTrue(switchConfirmed, '更换确认') ? { switchConfirmed: true as const } : {}),
        }
      },
    },
    getReport: { log: 'quiet-success', input: (value) => ({ reportId: requireIdentifier(requirePlainObject(value, ['reportId'], '汇报').reportId, '汇报编号') }) },
    readMail: { log: 'quiet-success', input: (value) => readRef(requirePlainObject(value, ['reportId', 'mailId'], '邮件')) },
    changeMail: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['reportId', 'mailId', 'change'], '邮件改动')
        return { ...readRef(input), change: readChange(input.change) }
      },
    },
    draftReply: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['reportId', 'mailId', 'source'], '回信要求')
        const { optionId, instruction } = requirePlainObject(input.source, ['optionId', 'instruction'], '回信要求')
        if ((optionId === undefined) === (instruction === undefined)) throw new UiBridgeValidationError('回信要求格式错误')
        return {
          ...readRef(input),
          source: optionId === undefined ? { instruction: requireNonEmptyString(instruction, '回信要求', MAIL_LIMITS.maxInstructionLength) } : { optionId: requireIdentifier(optionId, '回法编号') },
        }
      },
    },
    translateMail: { log: 'normal', input: (value) => readRef(requirePlainObject(value, ['reportId', 'mailId'], '邮件')) },
    openWebmail: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['providerId', 'page'], '邮箱网页')
        const providerId = requireEnumValue(input.providerId, providers, '邮箱类型')
        return { providerId, page: requireEnumValue(input.page, pages[providerId], '网页') }
      },
    },
  },
})
