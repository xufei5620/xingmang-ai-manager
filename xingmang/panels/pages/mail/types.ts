import type {
  MailAiFamily, MailAppState, MailBody, MailBucket, MailPrivacyCategory, MailProviderId, MailReplyDraft, MailReport, MailTranslation,
} from '../../../core/mail-contract'

/** 失败时带一句能直接给客户看的话。 */
export type ActionResult<T = null> = { readonly data: T; readonly error?: undefined } | { readonly data?: undefined; readonly error: string }

export type MailSetupStep = 'choose' | 'credential' | 'privacy'

/** 停在哪一屏。放在外面存，切到别的页面再回来还在原处。 */
export type MailView =
  | { readonly screen: 'report'; readonly reportId: string | null; readonly mailId: string | null }
  | { readonly screen: 'settings' }
  | { readonly screen: 'setup'; readonly step: MailSetupStep; readonly providerId: MailProviderId; readonly mailboxId?: string; readonly from: 'report' | 'settings' | 'setup' }

export interface MailActions {
  connect(input: { providerId: MailProviderId; address: string; credential: string; mailboxId?: string }): Promise<ActionResult>
  disconnect(mailboxId: string): Promise<ActionResult>
  readClipboard(): Promise<string>
  /** 打开这家邮箱的网页，地址写死在主进程。 */
  openWebmail(providerId: MailProviderId, page: 'inbox' | 'credential'): void
  copy(text: string): Promise<boolean>
  setDailyTime(time: string): void
  setAiFamily(family: MailAiFamily): void
  setFiltered(category: MailPrivacyCategory, filtered: boolean): void
  setSenderBlocked(senderId: string, blocked: boolean): void
  setKeywords(keywords: ReadonlyArray<string>): void
  acceptAndStart(): Promise<ActionResult>
  runNow(): void
  rerun(reportId: string, family: MailAiFamily): void
  recharge(): void
  setDone(mailId: string, done: boolean): void
  setBucket(mailId: string, bucket: MailBucket | null): void
  setImportant(mailId: string, important: boolean): void
  setReminder(mailId: string, on: boolean): Promise<ActionResult>
  draftReply(mailId: string, source: MailReplyDraft['source']): Promise<ActionResult<MailReplyDraft>>
  translate(mailId: string): Promise<ActionResult<MailTranslation>>
}

export interface MailData {
  readonly state: MailAppState
  /** 正在看的那份汇报，还没读到是 null。 */
  readonly report: MailReport | null
  /** 点开的那封信，还没读到是 null。 */
  readonly body: MailBody | null
  readonly now: Date
  /** 同意之前要看的那句说明，由接数据的那一层给，改字不用动页面。 */
  readonly disclosure: (modelName: string) => string
}
