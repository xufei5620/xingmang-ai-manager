import type { InvoiceProfile, InvoiceProfileDetailField, InvoiceProfileKind } from '../../../../core/invoice-contract'

export interface InvoiceProfileDraft extends Record<InvoiceProfileDetailField, string> {
  /** 新增的没有编号。 */
  id: string | null
  kind: InvoiceProfileKind
  title: string
  taxId: string
  pasted: string
  /** 从粘贴的那段里认出几项。 */
  recognizedCount: number
  showDetails: boolean
  /** 税号没填完时先不报错，离开输入框才说。 */
  taxIdChecked: boolean
  /** 为了开专用发票来补的几栏；平时是空的。 */
  requiredFields: ReadonlyArray<InvoiceProfileDetailField>
}

export function createProfileDraft(profile?: InvoiceProfile, requiredFields: ReadonlyArray<InvoiceProfileDetailField> = []): InvoiceProfileDraft {
  return {
    id: profile?.id ?? null,
    kind: profile?.kind ?? 'business',
    title: profile?.title ?? '',
    taxId: profile?.taxId ?? '',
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

export interface RecognizedProfile extends Record<InvoiceProfileDetailField, string> {
  title: string
  taxId: string
}

/** 客户从聊天、邮件里复制来的一整段开票信息，认出是哪一栏。认不出就留空，不猜。 */
export function recognizeInvoiceText(text: string): RecognizedProfile {
  const lines = text.split(/\n|[;；]/).map((line) => line.trim()).filter(Boolean)
  return {
    title: firstMatch(text, /(?:名称|抬头|单位|公司名)[^:：\n]*[:：]\s*([^\n;；]+)/)
      || lines.find((line) => /(?:公司|工作室|商行|店|厂|中心|学校|合作社|事务所)[）)]?$/.test(line)) || '',
    taxId: firstMatch(text, /(?:^|[^0-9A-Za-z])([0-9A-Za-z]{18}|[0-9A-Za-z]{15})(?![0-9A-Za-z])/).toUpperCase(),
    address: firstMatch(text, /地址[^:：\n]*[:：]\s*([^\n;；]*?)(?:\s+[\d-]{7,})?\s*(?:\n|[;；]|$)/),
    phone: firstMatch(text, /(?:电话|地址[^\n]*?)[^\d\n]*?(\d{3,4}-?\d{7,8}|1\d{10})(?!\d)/),
    bankName: firstMatch(text, /(?:开户行|开户银行)[^:：\n]*[:：]\s*([^\d\n;；]+)/),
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
  if (draft.title.trim() === '') return false
  if (draft.kind === 'personal') return draft.requiredFields.length === 0
  return draft.taxId !== '' && findTaxIdProblem(draft.taxId) === null && draft.requiredFields.every((field) => draft[field].trim() !== '')
}
