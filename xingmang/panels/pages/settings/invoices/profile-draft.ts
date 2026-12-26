import { isValidEmail } from './invoice-view'
import type { InvoiceProfile, InvoiceProfileDetailField, InvoiceProfileKind } from '../../../../core/invoice-contract'

export interface InvoiceProfileDraft extends Record<InvoiceProfileDetailField, string> {
  /** 新增的没有编号。 */
  id: string | null
  kind: InvoiceProfileKind
  title: string
  taxId: string
  /** 收发票的邮箱。已经有能用的就不问，存的时候沿用那个。 */
  email: string
  asksEmail: boolean
  pasted: string
  /** 从粘贴的那段里认出几项。 */
  recognizedCount: number
  showDetails: boolean
  /** 税号没填完时先不报错，离开输入框才说。 */
  taxIdChecked: boolean
  /** 为了开专用发票来补的几栏；平时是空的。 */
  requiredFields: ReadonlyArray<InvoiceProfileDetailField>
}

/** knownEmail 是客户已经设过的接收邮箱；抬头必须带邮箱，一个都没有时才出那一栏。 */
export function createProfileDraft(knownEmail: string, profile?: InvoiceProfile, requiredFields: ReadonlyArray<InvoiceProfileDetailField> = []): InvoiceProfileDraft {
  const email = profile?.email || knownEmail
  return {
    id: profile?.id ?? null,
    kind: profile?.kind ?? 'business',
    title: profile?.title ?? '',
    taxId: profile?.taxId ?? '',
    email,
    asksEmail: email === '',
    address: profile?.address ?? '',
    phone: profile?.phone ?? '',
    bankName: profile?.bankName ?? '',
    bankAccount: profile?.bankAccount ?? '',
    pasted: '',
    recognizedCount: 0,
    showDetails: requiredFields.length > 0 || Boolean(profile?.address || profile?.phone || profile?.bankName || profile?.bankAccount),
    taxIdChecked: false,
    requiredFields,
  }
}

export function normalizeTaxId(text: string): string {
  return text.replace(/\s/g, '').toUpperCase()
}

export function findTaxIdProblem(taxId: string): string | null {
  if (taxId === '' || /^(?:[0-9A-Z]{18}|[0-9A-Z]{15})$/.test(taxId)) return null
  return /[^0-9A-Z]/.test(taxId) ? '税号仅含数字和字母' : `税号应为 18 位，当前 ${taxId.length} 位`
}

function firstMatch(text: string, pattern: RegExp): string {
  return pattern.exec(text)?.[1]?.trim() ?? ''
}

/** 粘成一整行时，后面几栏的名字：从这里起都不是这一栏的内容。 */
const nextLabel = /[\s,，、]+(?:税号|纳税人识别号|统一社会信用代码|信用代码|(?:单位|注册|公司|企业)?地址|(?:联系)?电话|开户|银行账[号户]|账号|帐号|(?:接收)?邮箱)[^:：]{0,12}[:：].*$/
/** 中间一个空格都没有的。“公司地址”“银行账号”前两个字多半是上一栏的结尾，不算进名字里。 */
const gluedLabel = /(?:税号|纳税人识别号|统一社会信用代码|信用代码|(?:单位|注册)?地址|(?:联系)?电话|开户|账号|帐号|(?:接收)?邮箱)[^:：]{0,12}[:：].*$/
const trailingPhone = /(?:\s+[\d-]{7,}|[\s,，、]*(?:\d{3,4}-?\d{7,8}|1\d{10}))$/

function beforeNextLabel(text: string): string {
  return text.replace(nextLabel, '').replace(gluedLabel, '').trim()
}

const bankLabel = /(?:账号|帐号|账户|帐户|卡号|开户|银行)/
const taxLabel = /(?:税号|纳税人识别号|信用代码|税务登记号)[^:：\n0-9A-Za-z]*[:：]?\s*((?:[0-9A-Za-z]+[ \t-]*)+)/

/** 先认写明“税号”的那一串，中间有空格也接起来；没写明的，像银行账号的不算。 */
function recognizeTaxId(text: string): string {
  let joined = ''
  let shorter = ''
  for (const part of firstMatch(text, taxLabel).split(/[ \t-]+/)) {
    joined += part
    if (joined.length === 18) return joined.toUpperCase()
    if (joined.length === 15) shorter = joined.toUpperCase()
  }
  if (shorter) return shorter
  for (const line of text.split(/\n|[;；]/)) {
    if (bankLabel.test(line)) continue
    const found = firstMatch(line, /(?:^|[^0-9A-Za-z])([0-9A-Za-z]{18}|[0-9A-Za-z]{15})(?![0-9A-Za-z])/).toUpperCase()
    // 统一社会信用代码以 91、92 这类开头；别的一长串纯数字多半是银行账号，不猜。
    if (/[A-Z]/.test(found) || /^9[1-3]\d{16}$/.test(found)) return found
  }
  return ''
}

export interface RecognizedProfile extends Record<InvoiceProfileDetailField, string> {
  title: string
  taxId: string
}

/** 客户从聊天、邮件里复制来的一整段开票信息，认出是哪一栏。认不出就留空，不猜。 */
export function recognizeInvoiceText(text: string): RecognizedProfile {
  const lines = text.split(/\n|[;；]/).map((line) => line.trim()).filter(Boolean)
  return {
    title: beforeNextLabel(firstMatch(text, /(?:名称|抬头|单位|公司名)[^:：\n]*[:：]\s*([^\n;；]+)/))
      || lines.find((line) => /(?:公司|工作室|商行|店|厂|中心|学校|合作社|事务所)[）)]?$/.test(line)) || '',
    taxId: recognizeTaxId(text),
    address: beforeNextLabel(firstMatch(text, /地址[^:：\n]*[:：]\s*([^\n;；]*)/)).replace(trailingPhone, ''),
    phone: firstMatch(text, /(?:电话|地址[^\n]*?)[^\d\n]*?(\d{3,4}-?\d{7,8}|1\d{10})(?!\d)/),
    bankName: beforeNextLabel(firstMatch(text, /(?:开户行|开户银行)[^:：\n]*[:：]\s*([^\d\n;；]+)/)),
    bankAccount: firstMatch(text, /(?:账号|帐号|开户[^\n]*?)[^\d\n]*?(\d[\d ]{9,24}\d)(?!\d)/).replaceAll(' ', ''),
  }
}

/** 只覆盖认出来的那几栏，没认出的保留客户自己填的。 */
export function applyPastedText(draft: InvoiceProfileDraft, pasted: string): InvoiceProfileDraft {
  const recognized = recognizeInvoiceText(pasted)
  const found = Object.fromEntries(Object.entries(recognized).filter(([, value]) => value !== ''))
  return {
    ...draft,
    ...found,
    pasted,
    recognizedCount: Object.keys(found).length,
    taxIdChecked: true,
    showDetails: draft.showDetails || Boolean(recognized.address || recognized.phone || recognized.bankName || recognized.bankAccount),
  }
}

export function canSaveProfile(draft: InvoiceProfileDraft): boolean {
  if (draft.title.trim() === '' || (draft.asksEmail && !isValidEmail(draft.email.trim()))) return false
  if (draft.kind === 'personal') return draft.requiredFields.length === 0
  return draft.taxId !== '' && findTaxIdProblem(draft.taxId) === null && draft.requiredFields.every((field) => draft[field].trim() !== '')
}
