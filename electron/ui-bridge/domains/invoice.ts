import type { InvoiceDefaults, InvoiceDomainService, InvoiceProfileKind, InvoiceSaveProfileInput, InvoiceSubmitInput, InvoiceSubmitPurpose, InvoiceType } from '../core/invoice-contract'
import { fail, requireBoundedStringArray, requireEnumValue, requirePlainObject, requireSafeIntInRange, requireSingleLineId } from '../validators'
import { defineUiDomain } from './define'

const types: ReadonlySet<InvoiceType> = new Set(['ordinary', 'special'])
const profileKinds: ReadonlySet<InvoiceProfileKind> = new Set(['business', 'personal'])
const purposes: ReadonlySet<InvoiceSubmitPurpose['kind']> = new Set(['new', 'resubmit', 'reissue'])
const maximumRevision = Number.MAX_SAFE_INTEGER

function readId(value: unknown, name: string): string {
  return requireSingleLineId(value, name, 200)
}
function readClientRequestId(value: unknown): string {
  const id = requireSingleLineId(value, '操作编号', 64)
  return /^[A-Za-z0-9-]+$/.test(id) ? id : fail('操作编号格式不正确')
}
function readRevision(value: unknown): number {
  return requireSafeIntInRange(value, '版本', 1, maximumRevision)
}
function readText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length > 640 || /[\u0000\r\n]/.test(value)) return fail(`${name}格式不正确`)
  return value
}
function readRequestId(value: unknown): { readonly requestId: string } {
  return { requestId: readId(requirePlainObject(value, ['requestId'], '开票记录').requestId, '开票记录') }
}

const profileTexts = ['taxId', 'address', 'phone', 'bankName', 'bankAccount'] as const
function readProfile(value: unknown): InvoiceSaveProfileInput {
  const input = requirePlainObject(value, ['clientRequestId', 'profileId', 'expectedRevision', 'kind', 'title', 'email', ...profileTexts], '开票抬头')
  return {
    clientRequestId: readClientRequestId(input.clientRequestId),
    ...(input.profileId === undefined ? {} : { profileId: readId(input.profileId, '开票抬头') }),
    ...(input.expectedRevision === undefined ? {} : { expectedRevision: readRevision(input.expectedRevision) }),
    kind: requireEnumValue(input.kind, profileKinds, '抬头类型'),
    title: readText(input.title, '抬头名称'),
    email: readText(input.email, '邮箱'),
    ...Object.fromEntries(profileTexts.filter((name) => input[name] !== undefined).map((name) => [name, readText(input[name], '开票资料')])),
  }
}
function readPurpose(value: unknown): InvoiceSubmitPurpose {
  const { kind, requestId } = requirePlainObject(value, ['kind', 'requestId'], '开票方式')
  const purpose = requireEnumValue(kind, purposes, '开票方式')
  if (purpose !== 'new') return { kind: purpose, requestId: readId(requestId, '开票记录') }
  return requestId === undefined ? { kind: purpose } : fail('开票方式格式不正确')
}
function readSubmission(value: unknown): InvoiceSubmitInput {
  const input = requirePlainObject(value, ['purpose', 'clientRequestId', 'profileId', 'expectedProfileRevision', 'email', 'type', 'orderRefs', 'expectedAmountMinor'], '开票申请')
  return {
    purpose: readPurpose(input.purpose),
    clientRequestId: readClientRequestId(input.clientRequestId),
    profileId: readId(input.profileId, '开票抬头'),
    expectedProfileRevision: readRevision(input.expectedProfileRevision),
    email: readText(input.email, '邮箱'),
    type: requireEnumValue(input.type, types, '发票类型'),
    orderRefs: requireBoundedStringArray(input.orderRefs, '订单', 100, (item) => readId(item, '订单')),
    expectedAmountMinor: requireSafeIntInRange(input.expectedAmountMinor, '开票金额', 1, Number.MAX_SAFE_INTEGER),
  }
}
function readDefaults(value: unknown): Partial<InvoiceDefaults> {
  const input = requirePlainObject(value, ['profileId', 'email', 'type'], '开票默认设置')
  return {
    ...(input.profileId === undefined ? {} : { profileId: input.profileId === null ? null : readId(input.profileId, '开票抬头') }),
    ...(input.email === undefined ? {} : { email: input.email === null ? null : readText(input.email, '邮箱') }),
    ...(input.type === undefined ? {} : { type: requireEnumValue(input.type, types, '发票类型') }),
  }
}

// 抬头、税号、邮箱是客户的信息，带着它们的方法失败了也只记错误码。
export const invoiceDomain = defineUiDomain<InvoiceDomainService>()({
  id: 'invoice',
  events: 'account',
  methods: {
    getOverview: { log: 'quiet-success', input: 'none' },
    listRequests: {
      log: 'quiet-success',
      input(value) {
        if (value === undefined) return undefined
        const { cursor } = requirePlainObject(value, ['cursor'], '开票记录')
        return cursor === undefined ? {} : { cursor: requireSingleLineId(cursor, '翻页位置', 1_024) }
      },
    },
    saveProfile: { log: 'secret', input: readProfile },
    removeProfile: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['profileId', 'expectedRevision'], '开票抬头')
        return { profileId: readId(input.profileId, '开票抬头'), expectedRevision: readRevision(input.expectedRevision) }
      },
    },
    updateDefaults: { log: 'secret', input: readDefaults },
    submitRequest: { log: 'secret', input: readSubmission },
    withdrawRequest: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['clientRequestId', 'requestId', 'expectedRevision'], '撤回申请')
        return { clientRequestId: readClientRequestId(input.clientRequestId), requestId: readId(input.requestId, '开票记录'), expectedRevision: readRevision(input.expectedRevision) }
      },
    },
    saveDocument: { log: 'normal', input: readRequestId },
    sendDocument: { log: 'secret', input: readRequestId },
  },
})
