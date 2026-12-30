import type {
  MailAiFamily, MailAppState, MailBody, MailBucket, MailPrivacyCategory, MailProviderId, MailRef, MailReplyDraft, MailReport, MailTranslation, MailWebPage,
} from '../../../core/mail-contract'

/** 失败时带一句能直接给客户看的话。 */
export type ActionResult<T = null> = { readonly data: T; readonly error?: undefined } | { readonly data?: undefined; readonly error: string }

/** 只有主进程确认保存后才给回执。换过信就不能替客户关窗，换过账号也不能再撤销。 */
export interface MailMarkReceipt {
  readonly sameView: boolean
  readonly signal?: AbortSignal
}

/** `field` 是错在哪一格；断网、服务器连不上，跟两格都没关系的不写。 */
export type ConnectResult = { readonly data: null; readonly error?: undefined } | { readonly data?: undefined; readonly error: string; readonly field?: 'address' | 'credential' }

export type MailSetupStep = 'choose' | 'credential' | 'privacy'

/** 停在哪一屏。放在外面存，切到别的页面再回来还在原处。 */
export type MailView =
  | { readonly screen: 'report'; readonly reportId: string | null; readonly mailId: string | null }
  | { readonly screen: 'settings' }
  | { readonly screen: 'setup'; readonly step: MailSetupStep; readonly providerId: MailProviderId; readonly mailboxId?: string; readonly from: 'report' | 'settings' | 'setup' }

/** 改设置的几个等存好了（或没存成）才算完；没存成的提示由接数据的那一层给。 */
export interface MailActions {
  rememberAddress?(address: string): void
  /** 本次提交可能在本页就被拦下，仍要收掉上一次的结果。 */
  clearConnectionFailure?(): void
  connect(input: { providerId: MailProviderId; address: string; credential: string; mailboxId?: string }): Promise<ConnectResult>
  disconnect(mailboxId: string): Promise<ActionResult>
  /** 打开这家邮箱的网页，地址写死在主进程。 */
  openWebmail(providerId: MailProviderId, page: MailWebPage): void
  copy(text: string): Promise<boolean>
  setDailyTime(time: string): Promise<unknown>
  setAiFamily(family: MailAiFamily): void
  setFiltered(category: MailPrivacyCategory, filtered: boolean): void
  setSenderBlocked(senderId: string, blocked: boolean): void
  setKeywords(keywords: ReadonlyArray<string>): Promise<unknown>
  /** 带上说明里写着的那一家，不能让主进程另外挑。 */
  acceptAndStart(aiFamily: MailAiFamily): Promise<ActionResult>
  runNow(): void
  /** 换了一家的，叫它之前已经让客户确认过。 */
  rerun(reportId: string, family: MailAiFamily): void
  recharge(): void
  /** 没读到汇报、没读到正文时，客户点“重新读取”。 */
  reloadReport(): void
  reloadMail(): void
  // 带上是哪一份汇报：点“撤销”的时候，客户可能已经切到别的日子了。
  setDone(mail: MailRef, done: boolean): Promise<MailMarkReceipt | null>
  setBucket(mail: MailRef, bucket: MailBucket | null): void
  setImportant(mail: MailRef, important: boolean): Promise<MailMarkReceipt | null>
  setReminder(mail: MailRef, on: boolean): Promise<ActionResult>
  draftReply(mail: MailRef, source: MailReplyDraft['source']): Promise<ActionResult<MailReplyDraft>>
  translate(mail: MailRef): Promise<ActionResult<MailTranslation>>
}

export interface MailData {
  readonly state: MailAppState
  readonly initialAddress?: string
  readonly connecting?: MailProviderId | null
  readonly connectionFailure?: string | null
  readonly connectionCheck?: { readonly failure: string | null; reload(): void }
  /** 正在看的那份汇报，还没读到是 null。 */
  readonly report: MailReport | null
  /** 没读到的原因，能直接给客户看；还在读是 null。 */
  readonly reportFailure: string | null
  readonly marking?: ReadonlySet<string>
  readonly markFailure?: (MailRef & { readonly message: string }) | null
  /** 点开的那封信，还没读到是 null。 */
  readonly body: MailBody | null
  readonly bodyFailure: string | null
  readonly now: Date
  /** 同意之前要看的那句说明，由接数据的那一层给，改字不用动页面。 */
  readonly disclosure: (modelName: string) => string
}
