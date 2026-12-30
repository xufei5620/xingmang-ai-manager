// 不要改这里。这一份抄自 xingmang/core/mail-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/**
 * 每日邮件汇报（M1-13）。只读：没有任何一个方法会发信、删信、挪信、标已读或写草稿箱。
 * 授权码只进不出：只有 `connectMailbox` 收它，任何返回值里都没有。
 */
export const MAIL_LIMITS = {
  maxMailboxes: 4,
  maxInstructionLength: 200,
  maxBlockedSenders: 200,
  maxBlockedKeywords: 50,
  maxKeywordLength: 40,
  maxReplyOptions: 3,
  dailyTimeStepMinutes: 30,
} as const

export type MailProviderId = 'qq' | 'netease' | 'icloud' | 'gmail'

/** 只选预设网页。网易收件箱由主进程按已连接的邮箱决定，不从界面传地址。 */
export type MailWebPage = 'inbox' | 'credential' | 'credential-126' | 'credential-yeah' | 'two-step'

/** 一个邮箱后缀归哪一家、客户平常怎么叫它。`providerId` 是 null 的现在还接不了。 */
export interface MailDomain {
  readonly providerId: MailProviderId | null
  readonly name: string
}

/**
 * 认得出的邮箱后缀。谷歌允许公司用自己的域名，所以选了 Gmail、又不在这里的后缀都会去连谷歌：
 * 漏一个个人邮箱，客户的地址和授权码就交给了谷歌；写进一个公司的域名，那家公司就连不上。
 */
export const MAIL_DOMAINS = {
  'qq.com': { providerId: 'qq', name: 'QQ 邮箱' },
  'vip.qq.com': { providerId: 'qq', name: 'QQ 邮箱' },
  'foxmail.com': { providerId: 'qq', name: 'Foxmail 邮箱' },
  '163.com': { providerId: 'netease', name: '163 邮箱' },
  '126.com': { providerId: 'netease', name: '126 邮箱' },
  'yeah.net': { providerId: 'netease', name: 'yeah.net 邮箱' },
  'icloud.com': { providerId: 'icloud', name: 'iCloud' },
  'me.com': { providerId: 'icloud', name: 'iCloud' },
  'mac.com': { providerId: 'icloud', name: 'iCloud' },
  'gmail.com': { providerId: 'gmail', name: 'Gmail' },
  'googlemail.com': { providerId: 'gmail', name: 'Gmail' },
  'outlook.com': { providerId: null, name: 'Outlook 邮箱' },
  'hotmail.com': { providerId: null, name: 'Outlook 邮箱' },
  'live.com': { providerId: null, name: 'Outlook 邮箱' },
  'msn.com': { providerId: null, name: 'Outlook 邮箱' },
  'windowslive.com': { providerId: null, name: 'Outlook 邮箱' },
  'vip.163.com': { providerId: null, name: '163 VIP 邮箱' },
  'vip.126.com': { providerId: null, name: '126 VIP 邮箱' },
  '188.com': { providerId: null, name: '188 邮箱' },
  'vip.188.com': { providerId: null, name: '188 VIP 邮箱' },
  'sina.com': { providerId: null, name: '新浪邮箱' }, 'sina.cn': { providerId: null, name: '新浪邮箱' }, 'sina.com.cn': { providerId: null, name: '新浪邮箱' }, 'vip.sina.com': { providerId: null, name: '新浪邮箱' }, 'vip.sina.cn': { providerId: null, name: '新浪邮箱' },
  'sohu.com': { providerId: null, name: '搜狐邮箱' }, 'vip.sohu.com': { providerId: null, name: '搜狐邮箱' },
  'aliyun.com': { providerId: null, name: '阿里云邮箱' },
  '139.com': { providerId: null, name: '139 邮箱' },
  '189.cn': { providerId: null, name: '189 邮箱' },
  'wo.cn': { providerId: null, name: '沃邮箱' }, 'wo.com.cn': { providerId: null, name: '沃邮箱' },
  '21cn.com': { providerId: null, name: '21CN 邮箱' },
  'tom.com': { providerId: null, name: 'TOM 邮箱' }, 'vip.tom.com': { providerId: null, name: 'TOM 邮箱' },
  '163.net': { providerId: null, name: '163.net 邮箱' },
  '263.net': { providerId: null, name: '263 邮箱' },
  '2980.com': { providerId: null, name: '2980 邮箱' },
  '88.com': { providerId: null, name: '88 邮箱' },
  'dingtalk.com': { providerId: null, name: '钉钉邮箱' },
  'petalmail.com': { providerId: null, name: '花瓣邮箱' },
  'sogou.com': { providerId: null, name: '搜狗邮箱' },
  'eyou.com': { providerId: null, name: '亿邮邮箱' },
  'yahoo.com': { providerId: null, name: 'Yahoo 邮箱' }, 'ymail.com': { providerId: null, name: 'Yahoo 邮箱' }, 'rocketmail.com': { providerId: null, name: 'Yahoo 邮箱' },
  'aol.com': { providerId: null, name: 'AOL 邮箱' }, 'aim.com': { providerId: null, name: 'AOL 邮箱' }, 'aol.co.uk': { providerId: null, name: 'AOL 邮箱' }, 'aol.de': { providerId: null, name: 'AOL 邮箱' }, 'aol.fr': { providerId: null, name: 'AOL 邮箱' },
  'proton.me': { providerId: null, name: 'Proton 邮箱' }, 'protonmail.com': { providerId: null, name: 'Proton 邮箱' }, 'protonmail.ch': { providerId: null, name: 'Proton 邮箱' }, 'pm.me': { providerId: null, name: 'Proton 邮箱' },
  'tutanota.com': { providerId: null, name: 'Tuta 邮箱' }, 'tuta.com': { providerId: null, name: 'Tuta 邮箱' }, 'tuta.io': { providerId: null, name: 'Tuta 邮箱' }, 'tutamail.com': { providerId: null, name: 'Tuta 邮箱' },
  'gmx.com': { providerId: null, name: 'GMX 邮箱' }, 'gmx.net': { providerId: null, name: 'GMX 邮箱' }, 'gmx.de': { providerId: null, name: 'GMX 邮箱' }, 'gmx.at': { providerId: null, name: 'GMX 邮箱' }, 'gmx.ch': { providerId: null, name: 'GMX 邮箱' }, 'gmx.fr': { providerId: null, name: 'GMX 邮箱' }, 'gmx.co.uk': { providerId: null, name: 'GMX 邮箱' }, 'gmx.info': { providerId: null, name: 'GMX 邮箱' },
  'yandex.com': { providerId: null, name: 'Yandex 邮箱' }, 'yandex.ru': { providerId: null, name: 'Yandex 邮箱' }, 'yandex.by': { providerId: null, name: 'Yandex 邮箱' }, 'yandex.kz': { providerId: null, name: 'Yandex 邮箱' }, 'yandex.com.tr': { providerId: null, name: 'Yandex 邮箱' }, 'ya.ru': { providerId: null, name: 'Yandex 邮箱' },
  'mail.ru': { providerId: null, name: 'Mail.ru 邮箱' }, 'bk.ru': { providerId: null, name: 'Mail.ru 邮箱' }, 'inbox.ru': { providerId: null, name: 'Mail.ru 邮箱' }, 'list.ru': { providerId: null, name: 'Mail.ru 邮箱' }, 'internet.ru': { providerId: null, name: 'Mail.ru 邮箱' },
  'zoho.com': { providerId: null, name: 'Zoho 邮箱' }, 'zohomail.com': { providerId: null, name: 'Zoho 邮箱' },
  'mail.com': { providerId: null, name: 'Mail.com 邮箱' },
  'fastmail.com': { providerId: null, name: 'Fastmail 邮箱' }, 'fastmail.fm': { providerId: null, name: 'Fastmail 邮箱' },
  'naver.com': { providerId: null, name: 'Naver 邮箱' },
  'daum.net': { providerId: null, name: 'Daum 邮箱' }, 'hanmail.net': { providerId: null, name: 'Daum 邮箱' },
  'web.de': { providerId: null, name: 'WEB.DE 邮箱' },
  't-online.de': { providerId: null, name: 'T-Online 邮箱' },
  'orange.fr': { providerId: null, name: 'Orange 邮箱' },
  'comcast.net': { providerId: null, name: 'Comcast 邮箱' },
  'kakao.com': { providerId: null, name: 'Kakao 邮箱' },
  'hinet.net': { providerId: null, name: 'HiNet 邮箱' },
} as const satisfies Readonly<Record<string, MailDomain>>

/**
 * 在各国用当地后缀的那几家：yahoo.co.jp、outlook.fr。只认“名字 + 国家后缀”，live.某公司.com 不算。
 * `genericCodes` 看着是国家，其实谁都能注册来当普通后缀用，直接跟在名字后面的不算（live.io）。
 */
export const MAIL_REGIONAL_DOMAINS = {
  names: { outlook: 'Outlook 邮箱', hotmail: 'Outlook 邮箱', live: 'Outlook 邮箱', msn: 'Outlook 邮箱', yahoo: 'Yahoo 邮箱' },
  genericCodes: ['ai', 'cc', 'co', 'fm', 'gg', 'im', 'io', 'la', 'ly', 'me', 'sh', 'so', 'to', 'tv', 'vc', 'ws'],
} as const

/** 读信是主进程直接请求模型，不启动各家的命令行工具，所以写型号系列，没装工具也能用。 */
export type MailAiFamily = 'deepseek' | 'gpt' | 'claude' | 'grok' | 'gemini'

export interface MailAiOption {
  readonly family: MailAiFamily
  readonly displayName: string
  readonly available: boolean
  readonly unavailableReason: string | null
}

/** 验证码与登录提醒永远不发给 AI，没有开关，所以不在这里。 */
export type MailPrivacyCategory = 'bank' | 'medical' | 'payroll'

export type MailboxHealth = 'ok' | 'credential-invalid' | 'unreachable'

export interface MailboxSummary {
  readonly mailboxId: string
  readonly providerId: MailProviderId
  /** 中间打了星号的地址，完整地址不出主进程。 */
  readonly maskedAddress: string
  readonly health: MailboxHealth
}

export interface MailFrequentSender {
  readonly senderId: string
  readonly name: string
  readonly mailCount: number
  readonly blocked: boolean
}

export interface MailSettings {
  readonly revision: number
  /** 当地时间，`HH:mm`。 */
  readonly dailyTime: string
  readonly aiFamily: MailAiFamily | null
  /** true 是不发给 AI；没存过的一律当 true。 */
  readonly filtered: Readonly<Record<MailPrivacyCategory, boolean>>
  readonly blockedKeywords: readonly string[]
}

/** 只写要改的几项。把某一类从不发改成发，必须在 `allowConfirmed` 里带上这一类。 */
export interface MailSettingsChange {
  readonly expectedRevision: number
  readonly dailyTime?: string
  readonly aiFamily?: MailAiFamily
  readonly filtered?: Partial<Record<MailPrivacyCategory, boolean>>
  readonly allowConfirmed?: readonly MailPrivacyCategory[]
  readonly blockedKeywords?: readonly string[]
}

export type MailRunPhase = 'receiving' | 'filtering' | 'analyzing'

export type MailReportStatus =
  | 'running'
  /** 收到了信并且整理好了，或者没有要发给 AI 的，`failedMailboxIds` 里可能有连不上的。 */
  | 'ready'
  /** 所有邮箱都没读到。 */
  | 'mailbox-failed'
  | 'model-busy'
  | 'model-unavailable'
  | 'insufficient-balance'
  | 'subscription-limit'
  /** 有发出去了但没等到结果的，可能已经扣过费。后来又更新过的话，里面也有整理好的信。 */
  | 'result-unknown'
  | 'analysis-failed'

export type MailRerunOption =
  | { readonly kind: 'none' }
  /** 只能用原来的型号，例如充值以后。 */
  | { readonly kind: 'same-model'; readonly mayHaveCharged: boolean }
  | { readonly kind: 'any-model'; readonly mayHaveCharged: boolean }

export interface MailReportSummary {
  readonly reportId: string
  /** 当地日期，`YYYY-MM-DD`。每天只列最新的一份。 */
  readonly date: string
  readonly status: MailReportStatus
  readonly pendingReplyCount: number
  /** 这一次是几点开始整理的。 */
  readonly startedAt?: string
  /** 已经有分析结果的封数。 */
  readonly analyzedCount?: number
}

export type MailBucket = 'reply' | 'due' | 'other'

export interface MailDeadline {
  /** 信里的原话，已经核对过确实出现在引用的那句里。 */
  readonly text: string
  /** 本机按收信时间算出来的日期，算不准就是 null。 */
  readonly date: string | null
}

export interface MailReplyOption {
  readonly optionId: string
  readonly label: string
}

export interface MailItem {
  readonly mailId: string
  readonly mailboxId: string
  readonly providerId: MailProviderId
  readonly senderName: string
  readonly receivedAt: string
  readonly subject: string
  readonly bucket: MailBucket
  /** AI 写的一句话。没归纳到、或者引文对不上原文时为 null，界面改用标题。 */
  readonly summary: string | null
  /** 发给 AI 了但它没给出能用的结论，客户要自己看一眼。 */
  readonly needsLook: boolean
  readonly deadline: MailDeadline | null
  readonly replyOptions: readonly MailReplyOption[]
  readonly suspicious: boolean
  /** 不是中文的才有，例如“英文”。 */
  readonly foreignLanguage: string | null
  readonly truncated: boolean
  readonly done: boolean
  readonly importantSender: boolean
  /** 主进程按发件地址判断，界面不接收地址。老汇报没有这项时仍可尝试标记。 */
  readonly canMarkImportant?: boolean
  readonly reminder: 'unavailable' | 'off' | 'on'
}

export interface MailFilteredCounts {
  readonly verification: number
  readonly bank: number
  readonly medical: number
  readonly payroll: number
  /** 客户自己挡下的发件人和关键词。 */
  readonly custom: number
}

export interface MailReport {
  readonly reportId: string
  readonly date: string
  readonly status: MailReportStatus
  readonly phase: MailRunPhase | null
  /** 收到的总数，等于 `items` 加上 `filtered` 各项。 */
  readonly receivedCount: number
  /** 本次还没收到的总数，包括没读懂的邮件。再点“立即更新”会接着收。 */
  readonly skippedCount: number
  /** 未处理的邮件中，收信日期待确认的数量。不能算作新邮件。 */
  readonly undatedCount?: number
  readonly items: readonly MailItem[]
  readonly filtered: MailFilteredCounts
  readonly failedMailboxIds: readonly string[]
  /** 错过了时间、开机以后补的，写实际整理的时间。 */
  readonly lateGeneratedAt: string | null
  readonly aiFamily: MailAiFamily | null
  readonly rerun: MailRerunOption
}

export interface MailTranslation {
  readonly subject: string
  readonly paragraphs: readonly { readonly text: string; readonly translated: boolean }[]
  readonly numbersMismatch: boolean
}

/** 只有纯文字。`quote` 是 AI 引用的原话在第几段、第几个字到第几个字。 */
export interface MailBody {
  readonly mailId: string
  readonly paragraphs: readonly string[]
  readonly quote: { readonly paragraph: number; readonly start: number; readonly end: number } | null
  readonly suspiciousNote: string | null
  readonly suspiciousQuote: { readonly paragraph: number; readonly start: number; readonly end: number } | null
  readonly hiddenLinkCount: number
  readonly translation: MailTranslation | null
  /** 只随这封信的正文读回，查看旧稿不用再请求生成。 */
  readonly replyDrafts?: readonly MailReplyDraft[]
}

export type MailBlankKind = 'price' | 'date' | 'quantity' | 'phone' | 'address' | 'account' | 'link'

/** 信和客户都没说过的事实一律留空，填完才能复制。 */
export type MailDraftPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'blank'; readonly blankId: string; readonly blank: MailBlankKind; readonly label: string }

export interface MailReplyDraft {
  readonly mailId: string
  readonly source: { readonly optionId: string } | { readonly instruction: string }
  readonly parts: readonly MailDraftPart[]
  /** 不是中文的草稿才有，只给看。 */
  readonly chineseMeaning: string | null
}

export interface MailAppState {
  readonly mailboxes: readonly MailboxSummary[]
  readonly settings: MailSettings
  readonly aiOptions: readonly MailAiOption[]
  readonly frequentSenders: readonly MailFrequentSender[]
  readonly reports: readonly MailReportSummary[]
  readonly runningReportId: string | null
  /** 客户点过“同意并开始”才会定时整理。 */
  readonly enabled: boolean
  readonly nextRunAt: string | null
  /** 交接记录暂时无法核对时，说明手动整理的扣费风险。 */
  readonly historyNotice?: string
  /** 邮箱已断开，仍有本机文件需要清理。重新读取时重试，不妨碍使用其他邮箱。 */
  readonly cleanupNotice?: string
  /** 系统没有可用的密钥保管：授权码和汇报只留在内存，退出就没了。 */
  readonly sessionOnly: boolean
  /** 存着的邮箱和过滤设置读不出来了，每日汇报停着：要重新连接、重新设过滤。以前的汇报没有删。 */
  readonly settingsLost: boolean
  /** 已到期、还没点开或确认的。重开软件以后也能接着看。 */
  readonly reminders: readonly MailReminder[]
  /** 邮件汇报被远程停用了：连不了邮箱、不整理，以前的汇报照看。缺省是没停。 */
  readonly switchedOff?: boolean
}

export interface MailReminder {
  readonly reminderId: string
  readonly summary: string
  readonly dueDate: string
  /** null 是原来那份汇报已经清理，只剩这一句话。 */
  readonly mail: MailRef | null
}

export type MailErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'FEATURE_OFF'
  | 'INVALID_INPUT'
  | 'SETTINGS_CHANGED'
  | 'CONFIRMATION_REQUIRED'
  | 'MAILBOX_ALREADY_CONNECTED'
  | 'CREDENTIAL_REJECTED'
  | 'MAILBOX_UNREACHABLE'
  | 'MAILBOX_NOT_FOUND'
  | 'CONSENT_REQUIRED'
  | 'RUN_IN_PROGRESS'
  | 'REPORT_NOT_FOUND'
  | 'MAIL_NOT_FOUND'
  | 'NOT_AVAILABLE_FOR_MAIL'
  | 'PRIVACY_RULES_CHANGED'
  | 'RERUN_NOT_ALLOWED'
  | 'INSUFFICIENT_BALANCE'
  | 'SUBSCRIPTION_LIMIT'
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_BUSY'
  | 'RESULT_UNKNOWN'
  | 'INVALID_AI_RESULT'
  | 'SERVER_ERROR'

type MailResult<T> = Promise<UiResult<T, MailErrorCode>>

export interface MailConnectInput {
  readonly providerId: MailProviderId
  readonly address: string
  readonly credential: string
  /** 授权码失效以后重新连接同一个邮箱。 */
  readonly mailboxId?: string
}

export interface MailRerunInput {
  readonly reportId: string
  readonly aiFamily: MailAiFamily
  readonly clientRequestId: string
  readonly switchConfirmed?: true
}

export interface MailRef {
  readonly reportId: string
  readonly mailId: string
}

export type MailChange =
  | { readonly kind: 'done'; readonly done: boolean }
  /** 改到别的类，null 是撤销。 */
  | { readonly kind: 'bucket'; readonly bucket: MailBucket | null }
  /** 标为重要：这封算待回复，这个人以后的信也算。 */
  | { readonly kind: 'important-sender'; readonly important: boolean }
  | { readonly kind: 'reminder'; readonly on: boolean }

export type MailEvent =
  | { readonly type: 'state'; readonly sessionRevision: number; readonly state: MailAppState }
  | { readonly type: 'report'; readonly sessionRevision: number; readonly report: MailReport }
  | { readonly type: 'reminder'; readonly sessionRevision: number; readonly reminder: MailReminder }

/** 每个方法只收一个对象；是不是当前账号，由公用的桥在每次调用时核对。 */
export interface MailDomainService {
  /** 邮件页进出时带上展示状态，不再读取原信时可回传客户已查看的那一条。其他页只读，不带参数。 */
  getState(input?: { readonly viewingMail: boolean } | { readonly seenReminderId: string }): MailResult<MailAppState>
  connectMailbox(input: MailConnectInput): MailResult<MailboxSummary>
  /** 删掉这个邮箱的授权码、它在每份汇报里的信和提醒。断开最后一个，每日汇报跟着关掉。 */
  disconnectMailbox(input: { readonly mailboxId: string }): MailResult<MailAppState>
  updateSettings(input: MailSettingsChange): MailResult<MailSettings>
  setSenderBlocked(input: { readonly senderId: string; readonly blocked: boolean }): MailResult<readonly MailFrequentSender[]>
  /**
   * “同意并开始”。记下同意的时间和型号，马上开始整理第一份，不等它做完就返回。
   * `aiFamily` 是客户点的时候说明里写着的那一家；跟主进程现在要用的不一样就不开始，请客户重看。
   */
  acceptAndStart(input: { readonly clientRequestId: string; readonly aiFamily: MailAiFamily }): MailResult<MailReport>
  runNow(input: { readonly clientRequestId: string }): MailResult<MailReport>
  /**
   * 只重做已经收好的那一批，不再连邮箱。换一家 AI 等于把整批信发给另一家，客户没在弹窗里确认过就不带
   * `switchConfirmed`，主进程不发。
   */
  rerun(input: MailRerunInput): MailResult<MailReport>
  getReport(input: { readonly reportId: string }): MailResult<MailReport>
  readMail(input: MailRef): MailResult<MailBody>
  changeMail(input: MailRef & { readonly change: MailChange }): MailResult<MailReport>
  /** 点了才请求一次模型；同一个回法再点，直接给存着的那份。 */
  draftReply(input: MailRef & { readonly source: MailReplyDraft['source'] }): MailResult<MailReplyDraft>
  translateMail(input: MailRef): MailResult<MailTranslation>
  /** 用系统浏览器打开这家邮箱的网页，地址写死在主进程。 */
  openWebmail(input: { readonly providerId: MailProviderId; readonly page: MailWebPage }): MailResult<null>
  subscribe(listener: (event: MailEvent) => void): UiUnsubscribe
}
