import type { MailAppState, MailBody, MailItem, MailReplyDraft, MailReport, MailTranslation } from '../../core/mail-contract'

/** 界面稿画的是这一天早上。 */
export const mailNow = new Date(2026, 11, 24, 9, 0)

export const mailState: MailAppState = {
  enabled: true,
  mailboxes: [
    { mailboxId: 'box-qq', providerId: 'qq', maskedAddress: 'a***x@qq.com', health: 'ok' },
    { mailboxId: 'box-gmail', providerId: 'gmail', maskedAddress: 'a***x@gmail.com', health: 'ok' },
  ],
  settings: { revision: 1, dailyTime: '08:00', aiFamily: 'deepseek', filtered: { bank: true, medical: true, payroll: true }, blockedKeywords: [] },
  aiOptions: [
    { family: 'deepseek', displayName: 'DeepSeek', available: true, unavailableReason: null },
    { family: 'gpt', displayName: 'GPT', available: true, unavailableReason: null },
    { family: 'claude', displayName: 'Claude', available: true, unavailableReason: null },
    { family: 'grok', displayName: 'Grok', available: true, unavailableReason: null },
    { family: 'gemini', displayName: 'Gemini', available: true, unavailableReason: null },
  ],
  frequentSenders: ([['陈越', 4], ['林老师', 6], ['赵姐', 3], ['陶艺协会', 5], ['Mia Keller', 2], ['张医生', 2], ['妈妈', 1], ['周会计', 4]] as const)
    .map(([name, mailCount]) => ({ senderId: name, name, mailCount, blocked: false })),
  reports: [
    { reportId: 'day-24', date: '2026-12-24', status: 'ready', pendingReplyCount: 3 },
    { reportId: 'day-23', date: '2026-12-23', status: 'ready', pendingReplyCount: 0 },
    { reportId: 'day-22', date: '2026-12-22', status: 'ready', pendingReplyCount: 1 },
    { reportId: 'day-21', date: '2026-12-21', status: 'ready', pendingReplyCount: 0 },
  ],
  runningReportId: null,
  nextRunAt: new Date(2026, 11, 25, 8, 0).toISOString(),
  sessionOnly: false,
  settingsLost: false,
  reminders: [],
}

function mail(change: Pick<MailItem, 'mailId' | 'senderName' | 'subject'> & Partial<MailItem>): MailItem {
  return {
    mailboxId: 'box-qq', providerId: 'qq', receivedAt: new Date(2026, 11, 23, 15, 20).toISOString(), bucket: 'other', summary: null, needsLook: false,
    deadline: null, replyOptions: [], suspicious: false, foreignLanguage: null, truncated: false, done: false, importantSender: false, reminder: 'unavailable', ...change,
  }
}

const otherMails: ReadonlyArray<MailItem> = ([
  ['fake', '邮箱管理员', '您的邮箱即将停用，请立即验证'], ['o1', '器材市集', '拉坯机年末最后三天'], ['o2', '云相册', '您有 3 张照片的回忆'],
  ['o3', '陶艺协会', '一月活动安排'], ['o4', '快递通知', '您的包裹已签收'], ['o5', '设计周刊', '本周 10 个展览'], ['o6', '课程平台', '上周报名汇总'],
  ['o7', '釉料铺子', '到货提醒：钴蓝'], ['o8', '云相册', '空间还剩 2 GB'], ['o9', '咖啡店', '会员日买一送一'], ['o10', '论坛', '您关注的帖子有新回复'],
  ['o11', '出行平台', '行程发票已开具'], ['o12', '市集主办方', '春季摊位开始报名'],
] as const).map(([mailId, senderName, subject], index) => mail({ mailId, senderName, subject, suspicious: mailId === 'fake', receivedAt: new Date(2026, 11, 23, 15, 20 - index).toISOString() }))

const mia = mail({
  mailId: 'mia', mailboxId: 'box-gmail', providerId: 'gmail', senderName: 'Mia Keller', subject: 'Your tea bowls in our March issue', bucket: 'reply', receivedAt: new Date(2026, 11, 24, 3, 8).toISOString(),
  summary: '杂志申请刊登茶碗照片', deadline: { text: 'by January 5', date: '2027-01-05' }, foreignLanguage: '英文', reminder: 'off',
  replyOptions: [{ optionId: 'agree', label: '同意刊登' }, { optionId: 'ask', label: '先确认用途' }, { optionId: 'decline', label: '婉拒刊登' }],
})

const importantMails: ReadonlyArray<MailItem> = [
  mail({
    mailId: 'chen', senderName: '陈越', subject: '客房茶杯采购咨询', bucket: 'reply', receivedAt: new Date(2026, 11, 23, 17, 42).toISOString(),
    summary: '订购 40 只茶杯，需报价', deadline: { text: '周五下班前', date: '2026-12-25' },
    replyOptions: [{ optionId: 'accept', label: '接受并报价' }, { optionId: 'later', label: '接受，延后交付' }, { optionId: 'decline', label: '婉拒' }],
  }),
  mail({
    mailId: 'lin', senderName: '林老师', subject: '周六亲子课时间调整', bucket: 'reply', receivedAt: new Date(2026, 11, 23, 20, 15).toISOString(),
    summary: '申请将周六课程改到下午', deadline: { text: '今天', date: '2026-12-24' },
    replyOptions: [{ optionId: 'two', label: '同意，下午两点' }, { optionId: 'three', label: '改为下午三点' }, { optionId: 'no', label: '周六下午不便' }],
  }),
  mia,
  mail({ mailId: 'dom', senderName: '域名续费', subject: '您的域名还有 2 天到期', bucket: 'due', receivedAt: new Date(2026, 11, 23, 9, 30).toISOString(), summary: 'taoxiaopu.example 续费，78 元/年', deadline: { text: '2026 年 12 月 26 日', date: '2026-12-26' }, truncated: true, reminder: 'off' }),
  mail({ mailId: 'rent', senderName: '赵姐', subject: '下季度房租', bucket: 'due', receivedAt: new Date(2026, 11, 23, 12, 6).toISOString(), summary: '工作室下季度房租，9,600 元', deadline: { text: '31 日前', date: '2026-12-31' }, reminder: 'off' }),
]

export const todayReport: MailReport = {
  reportId: 'day-24', date: '2026-12-24', status: 'ready', phase: null, receivedCount: 23, skippedCount: 0, items: [...importantMails, ...otherMails],
  filtered: { verification: 3, bank: 2, medical: 0, payroll: 0, custom: 0 }, failedMailboxIds: [], lateGeneratedAt: null, aiFamily: 'deepseek', rerun: { kind: 'none' },
}

export const quietReport: MailReport = {
  ...todayReport, reportId: 'day-23', date: '2026-12-23', receivedCount: 14, items: otherMails.slice(1), filtered: { verification: 0, bank: 2, medical: 0, payroll: 0, custom: 0 },
}

export const partlyFailedReport: MailReport = {
  ...todayReport, receivedCount: 5, items: [mia, ...otherMails.slice(4, 8)], filtered: { verification: 0, bank: 0, medical: 0, payroll: 0, custom: 0 }, failedMailboxIds: ['box-qq'],
}

/** 收到了信，还没分析成。 */
export const stoppedReport: MailReport = { ...todayReport, status: 'model-busy', items: [], filtered: { ...todayReport.filtered }, rerun: { kind: 'any-model', mayHaveCharged: false } }

function body(mailId: string, paragraphs: ReadonlyArray<string>, quoted?: string, change?: Partial<MailBody>): MailBody {
  const paragraph = quoted === undefined ? -1 : paragraphs.findIndex((text) => text.includes(quoted))
  const start = quoted === undefined ? 0 : paragraphs[paragraph]?.indexOf(quoted) ?? 0
  const range = quoted === undefined ? null : { paragraph, start, end: start + quoted.length }
  return { mailId, paragraphs, quote: range, suspiciousNote: null, suspiciousQuote: null, hiddenLinkCount: 0, translation: null, ...change }
}

const fakeParagraphs = ['尊敬的用户，您的邮箱容量异常，将在 24 小时内停用。', '请立即点击下方链接验证密码。']

export const mailBodies: Readonly<Record<string, MailBody>> = {
  chen: body('chen', ['您好，我经营一家民宿，上个月在市集购买过一对茶杯，客人反馈很好。', '计划为 12 间客房统一更换，共需 40 只，颜色与之前相同，无需刻字。', '请在周五下班前提供报价，希望春节前收到。', '陈越'], '请在周五下班前提供报价'),
  lin: body('lin', ['Alex 您好，周六上午学校临时安排家长会，有 6 个家庭无法参加。', '请问亲子课能否改到周六下午？两点或三点均可。家长需在今晚确认，请于今天回复。', '谢谢。'], '请问亲子课能否改到周六下午？'),
  mia: body('mia', ['Hi Alex,', 'I edit a small print magazine about clay. We would love to run your set of tea bowls in our March issue, two pages, with your name under the photos.', 'Could you let us know by January 5 if that is all right? We only need permission to print the four photos on your site, nothing else.', 'Best,\nMia'], 'Could you let us know by January 5 if that is all right?'),
  dom: body('dom', ['您的域名 taoxiaopu.example 将于 2026 年 12 月 26 日到期，续费价格为 78 元一年。', '到期后网站将无法访问，30 天内仍可续费。'], '将于 2026 年 12 月 26 日到期'),
  rent: body('rent', ['Alex 您好，下季度房租仍为 9,600 元，请于 31 日前转账。', '水管维修已安排在周日上午。'], '请于 31 日前转账'),
  fake: body('fake', fakeParagraphs, undefined, { suspiciousNote: '发件地址并非 QQ 邮箱官方，且要求立即点击链接。请勿点击或填写密码。', suspiciousQuote: { paragraph: 1, start: 0, end: fakeParagraphs[1]?.length ?? 0 }, hiddenLinkCount: 1 }),
}

export const miaTranslation: MailTranslation = {
  subject: '希望在三月刊刊登您的茶碗作品', numbersMismatch: false,
  paragraphs: ['Alex 您好：', '我是一本陶艺杂志的编辑，希望在三月刊用两页刊登您的茶碗作品，并在照片下方署名。', '请在 1 月 5 日前告知是否同意。仅需授权刊登您网站上的四张照片。', 'Mia'].map((text) => ({ text, translated: true })),
}

export function sampleDraft(mailId: string, source: MailReplyDraft['source']): MailReplyDraft {
  if (mailId === 'mia') return { mailId, source, parts: [{ kind: 'text', text: 'Hi Mia, thank you, I would be glad to see the bowls in your March issue. You are welcome to print the four photos with my name under them.' }], chineseMeaning: '感谢来信，很高兴作品能在三月刊刊登。同意使用四张照片并署名。' }
  if ('optionId' in source && source.optionId === 'accept') {
    return {
      mailId, source, chineseMeaning: null,
      parts: [
        { kind: 'text', text: '陈越您好，40 只可以制作，颜色与您购买的一致。单价 ' }, { kind: 'blank', blankId: 'price', blank: 'price', label: '价格' }, { kind: 'text', text: ' 元，预计 ' },
        { kind: 'blank', blankId: 'date', blank: 'date', label: '日期' }, { kind: 'text', text: ' 前送达。如无异议，请回复确认，我将安排制作。' },
      ],
    }
  }
  return { mailId, source, parts: [{ kind: 'text', text: '您好，来信收到。如有疑问，请随时联系。' }], chineseMeaning: null }
}
