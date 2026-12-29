import { describe, expect, it } from 'vitest'
import { MAIL_DOMAINS, MAIL_REGIONAL_DOMAINS } from '../../../core/mail-contract'
import { mailNow, mailState, partlyFailedReport, quietReport, stoppedReport, todayReport } from '../../fixtures/mail'
import {
  checkCredential, countUnanalyzed, credentialGuides, describeDeadline, draftKey, formatReceivedAt, groupMails, listReportDays, localDate, mailDomains, mailProviderIds, mailRegionalDomains, nameDay, needsGoogleConfirmation, reportHeadline, reportTitle, showTime, stepDailyTime,
} from './mail-view'

const today = localDate(mailNow)

describe('credentialGuides', () => {
  it('explains existing access and the prerequisites for app passwords in order', () => {
    const words = (id: keyof typeof credentialGuides) => credentialGuides[id].steps.map(({ title, note }) => title + (note ?? '')).join()
    expect(words('qq')).toContain('生成授权码')
    expect(words('netease')).toContain('新增授权密码')
    expect(credentialGuides.gmail.steps[0]?.title).toContain('两步验证')
    expect(words('gmail')).toContain('16 位应用专用密码')
    expect(words('gmail')).not.toContain('授权码')
    expect(credentialGuides.icloud.steps[0]?.title).toContain('双重认证')
    expect(words('icloud')).toContain('@icloud.com')
    expect(words('icloud')).toContain('登录和安全')
  })

  it('says in words everything the picture shows, because small windows leave the picture out', () => {
    for (const providerId of mailProviderIds) {
      const { steps, picture } = credentialGuides[providerId]
      const words = steps.map(({ title, note = '' }) => title + note).join()
      for (const shown of [picture.title, picture.rows[picture.target], picture.action]) expect(words, providerId).toContain(shown)
    }
  })
})

describe('needsGoogleConfirmation', () => {
  it('only asks for a complete address with an unknown suffix when Gmail is selected', () => {
    for (const providerId of mailProviderIds) {
      expect(needsGoogleConfirmation(providerId, ' lin@mail.company.example ')).toBe(providerId === 'gmail')
    }
    for (const address of ['', 'lin@', '@company.example', 'lin@company', 'li n@company.example', 'a@b@company.example']) {
      expect(needsGoogleConfirmation('gmail', address), address).toBe(false)
    }
  })

  it('keeps known providers and unsupported personal mail out of the confirmation step', () => {
    for (const suffix of [...Object.keys(MAIL_DOMAINS), 'hotmail.co.uk', 'yahoo.jp', 'outlook.com.au']) {
      expect(needsGoogleConfirmation('gmail', ` lin@${suffix.toUpperCase()} `), suffix).toBe(false)
    }
    expect(needsGoogleConfirmation('gmail', 'lin@gmail.com.example')).toBe(true)
  })

  it('defers a partial known suffix only while typing, never when connecting', () => {
    for (const domain of ['gmail.com', 'GoogleMail.COM', 'vip.qq.com']) {
      for (let length = 1; length <= domain.length; length++) {
        const address = `lin@${domain.slice(0, length)}`
        expect(needsGoogleConfirmation('gmail', address, 'typing'), address).toBe(false)
      }
    }
    for (const address of ['lin@gmail.c', 'lin@GoogleMail.co']) {
      expect(needsGoogleConfirmation('gmail', address), address).toBe(true)
    }
    for (const address of ['lin@company.co', 'lin@gmail.com.example', 'lin@notgmail.co']) {
      expect(needsGoogleConfirmation('gmail', address, 'typing'), address).toBe(true)
    }
  })
})

describe('checkCredential', () => {
  it('accepts a code pasted with the spaces and dashes the providers print', () => {
    expect(checkCredential('gmail', 'a@gmail.com', 'abcd efgh ijkl mnop')).toEqual({})
    expect(checkCredential('icloud', 'a@icloud.com', 'abcd-efgh-ijkl-mnop')).toEqual({})
    expect(checkCredential('netease', 'a@163.com', 'ABCD1234EFGH5678')).toEqual({})
    for (const extra of [' ', '\u3000', '\r\n', '\u200b', '\u00ad', '\ufeff']) expect(checkCredential('qq', 'a@qq.com', `abcd${extra}efgh${extra}ijkl${extra}mnop`), JSON.stringify(extra)).toEqual({})
  })

  it('names the common mistake, a login password, before the length', () => {
    expect(checkCredential('qq', 'a@qq.com', 'Passw0rd!')).toEqual({ credential: '这可能是登录密码，请输入 16 位授权码' })
    expect(checkCredential('qq', 'a@qq.com', 'abcdef')).toEqual({ credential: '授权码应为 16 位，当前 6 位' })
    expect(checkCredential('qq', 'a@qq.com', '')).toEqual({ credential: '请输入授权码' })
  })

  it('names what is wrong with each of the two boxes, not only with the first', () => {
    expect(checkCredential('qq', '12345', 'abcdefghijklmnop')).toEqual({ address: '请输入完整的邮箱地址' })
    expect(checkCredential('qq', '', '')).toEqual({ address: '请输入完整的邮箱地址', credential: '请输入授权码' })
    // 填的是另一家的地址，授权码多半也是那一家的，不按这一家的样子挑它的错。
    expect(checkCredential('gmail', 'a@163.com', 'ABCD1234EFGH5678')).toEqual({ address: '这是 163 邮箱的地址，请在左侧选择 163 邮箱' })
  })

  it('sends an address of another provider there before looking at the code', () => {
    const code = 'abcdefghijklmnop'
    expect(checkCredential('gmail', 'abc@163.com', code)).toEqual({ address: '这是 163 邮箱的地址，请在左侧选择 163 邮箱' })
    expect(checkCredential('gmail', ' ABC@Foxmail.com ', '')).toEqual({ address: '这是 Foxmail 邮箱的地址，请在左侧选择 QQ 邮箱' })
    expect(checkCredential('gmail', 'abc@126.com', code)).toEqual({ address: '这是 126 邮箱的地址，请在左侧选择 163 邮箱' })
    expect(checkCredential('qq', 'abc@me.com', code)).toEqual({ address: '这是 iCloud 的地址，请在左侧选择 iCloud' })
    expect(checkCredential('icloud', 'abc@gmail.com', code)).toEqual({ address: '这是 Gmail 的地址，请在左侧选择 Gmail' })
    // 从设置里添加的时候左侧没有那四家，要回设置里选；换授权码、那家已经连着的，没有别处可选。
    expect(checkCredential('gmail', 'abc@163.com', code, 'back')).toEqual({ address: '这是 163 邮箱的地址，请返回后选择 163 邮箱' })
    expect(checkCredential('qq', 'abc@163.com', code, null)).toEqual({ address: '这是 163 邮箱的地址，请输入 QQ 邮箱的地址' })
  })

  it('gives an example for a suffix it does not know, and says which mail cannot be connected', () => {
    const code = 'abcdefghijklmnop'
    expect(checkCredential('qq', 'abc@company.example', code)).toEqual({ address: '请输入 QQ 邮箱的地址，例如 QQ 号@qq.com' })
    expect(checkCredential('netease', 'abc@company.example', code)).toEqual({ address: '请输入 163 邮箱的地址，例如 名字@163.com' })
    expect(checkCredential('icloud', 'abc@company.example', code)).toEqual({ address: '请输入 iCloud 的地址，例如 名字@icloud.com' })
    for (const domain of ['outlook.com', 'hotmail.com', 'live.com', 'MSN.com']) for (const providerId of mailProviderIds) expect(checkCredential(providerId, `abc@${domain}`, code), domain).toEqual({ address: '暂不支持 Outlook 邮箱' })
    expect(checkCredential('netease', 'abc@vip.163.com', code)).toEqual({ address: '暂不支持 163 VIP 邮箱' })
  })

  it('names every personal mailbox that cannot be connected, also with a country behind it', () => {
    const personalMail = {
      新浪邮箱: ['sina.com', 'sina.cn', 'vip.sina.com'], 搜狐邮箱: ['sohu.com'], 阿里云邮箱: ['aliyun.com'], 沃邮箱: ['wo.cn'], ' 139 邮箱': ['139.com'], ' 189 邮箱': ['189.cn'], ' TOM 邮箱': ['tom.com'], ' 21CN 邮箱': ['21cn.com'], ' 263 邮箱': ['263.net'],
      ' Outlook 邮箱': ['live.cn', 'outlook.jp', 'hotmail.co.uk', 'msn.cn'], ' Yahoo 邮箱': ['yahoo.com', 'yahoo.co.jp', 'yahoo.com.tw'], ' Proton 邮箱': ['proton.me'], ' Mail.ru 邮箱': ['mail.ru'],
    }
    for (const [name, domains] of Object.entries(personalMail)) for (const domain of domains) for (const providerId of mailProviderIds) expect(checkCredential(providerId, `abc@${domain}`, 'abcdefghijklmnop'), domain).toEqual({ address: `暂不支持${name}` })
    for (const domain of ['live.company.example', 'yahoo.company.example', 'outlook.company.co.uk', 'live.io', 'live.me', 'live.co']) expect(checkCredential('gmail', `abc@${domain}`, 'abcdefghijklmnop'), domain).toEqual({})
  })

  it('reads the same suffixes as the main process', () => {
    expect(mailDomains).toEqual(MAIL_DOMAINS)
    expect(mailRegionalDomains).toEqual(MAIL_REGIONAL_DOMAINS)
  })

  it('lets through every suffix that can be connected, and a company address at Google', () => {
    const suffixes = { qq: ['qq.com', 'vip.qq.com', 'foxmail.com', 'QQ.COM'], netease: ['163.com', '126.com', 'yeah.net'], icloud: ['icloud.com', 'me.com', 'mac.com'], gmail: ['gmail.com', 'googlemail.com', 'company.example', 'mail.company.example'] }
    for (const providerId of mailProviderIds) for (const suffix of suffixes[providerId]) expect(checkCredential(providerId, ` lin@${suffix} `, 'abcdefghijklmnop'), suffix).toEqual({})
  })
})

describe('days and times', () => {
  it('names today, yesterday, this week and older days', () => {
    expect(['2026-12-24', '2026-12-23', '2026-12-22', '2026-12-17'].map((date) => nameDay(date, today))).toEqual(['今天', '昨天', '周二', '12 月 17 日'])
    expect(reportTitle('2026-12-23', today)).toBe('昨日汇报')
    expect(reportTitle('2026-12-22', today)).toBe('12 月 22 日汇报')
  })

  it('crosses the year without losing a day', () => {
    expect(nameDay('2026-12-31', '2027-01-01')).toBe('昨天')
    expect(describeDeadline({ bucket: 'due', deadline: { text: '1 月 1 日', date: '2027-01-01' } }, '2026-12-31')).toEqual({ text: '明天到期', urgent: true })
  })

  it('keeps the words of a deadline without a date and marks a past one', () => {
    expect(describeDeadline({ bucket: 'reply', deadline: { text: '尽快', date: null } }, today)).toEqual({ text: '尽快', urgent: false })
    expect(describeDeadline({ bucket: 'reply', deadline: { text: '昨天', date: '2026-12-23' } }, today)).toEqual({ text: '已过期', urgent: true })
  })

  it('steps the daily time around midnight', () => {
    expect(stepDailyTime('23:45', 30)).toBe('00:15')
    expect(stepDailyTime('00:00', -30)).toBe('23:30')
    expect(showTime('08:00')).toBe('8:00')
    expect(showTime('00:15')).toBe('0:15')
  })

  it('shows nothing for a time that cannot be read', () => {
    expect(formatReceivedAt('not a date', mailNow)).toBe('')
  })
})

describe('groupMails', () => {
  it('sorts by the nearest deadline and puts the suspicious mail first among the others', () => {
    const { reply, due, other } = groupMails(todayReport.items)
    expect(reply.map(({ mailId }) => mailId)).toEqual(['lin', 'chen', 'mia'])
    expect(due.map(({ mailId }) => mailId)).toEqual(['dom', 'rent'])
    expect(other[0]?.mailId).toBe('fake')
  })

  it('moves handled mail to the end', () => {
    const items = todayReport.items.map((mail) => mail.mailId === 'lin' ? { ...mail, done: true } : mail)
    expect(groupMails(items).reply.map(({ mailId }) => mailId)).toEqual(['chen', 'mia', 'lin'])
  })
})

describe('reportHeadline', () => {
  it('says what is left to do', () => {
    expect(reportHeadline(todayReport)).toBe('23 封新邮件，3 封待回复')
    expect(reportHeadline(quietReport)).toBe('14 封新邮件，无需处理')
    expect(reportHeadline(partlyFailedReport)).toBe('5 封新邮件，1 封待回复')
    expect(reportHeadline({ ...todayReport, items: todayReport.items.map((mail) => ({ ...mail, done: true })) })).toBe('待回复邮件已全部处理')
    expect(reportHeadline({ ...todayReport, receivedCount: 0, items: [] })).toBe('没有新邮件')
  })

  it('never says nothing is needed while a mail still has to be read by the customer', () => {
    const unclear = quietReport.items.map((mail, index) => index < 2 ? { ...mail, needsLook: true } : mail)
    expect(reportHeadline({ ...quietReport, items: unclear })).toBe('14 封新邮件，其中 2 封请查看原文')
    expect(reportHeadline({ ...quietReport, items: unclear.map((mail) => ({ ...mail, done: true })) })).toBe('14 封新邮件，无需处理')
    expect(reportHeadline({ ...todayReport, items: todayReport.items.map((mail) => mail.mailId === 'o1' ? { ...mail, needsLook: true } : mail) })).toBe('23 封新邮件，3 封待回复，1 封请查看原文')
    expect(reportHeadline({ ...quietReport, items: todayReport.items.filter(({ mailId }) => mailId === 'fake') })).toBe('14 封新邮件，其中 1 封疑似诈骗')
  })

  it('never claims a stopped report was analysed', () => {
    expect(reportHeadline(stoppedReport)).toBe('已收取 23 封，尚未分析')
    expect(reportHeadline({ ...stoppedReport, items: todayReport.items.map((mail, index) => ({ ...mail, summary: index < 2 ? null : mail.subject })) })).toBe('23 封新邮件，2 封尚无分析结果')
    expect(reportHeadline({ ...stoppedReport, status: 'mailbox-failed' })).toBe('未能收取邮件')
  })
})

describe('lists and keys', () => {
  it('keeps one report per day and at most a week', () => {
    const many = Array.from({ length: 9 }, (_, index) => ({ ...mailState.reports[0]!, reportId: `r${index}`, date: `2026-12-${24 - index}` }))
    expect(listReportDays([{ ...many[0]!, reportId: 'newer' }, ...many]).map(({ reportId }) => reportId)).toEqual(['newer', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6'])
  })

  it('treats the same sentence with other spacing as one draft', () => {
    expect(draftKey({ instruction: ' 同意  两点 ' })).toBe(draftKey({ instruction: '同意 两点' }))
    expect(draftKey({ optionId: '同意 两点' })).not.toBe(draftKey({ instruction: '同意 两点' }))
  })

  it('counts every filtered kind', () => {
    expect(countUnanalyzed({ verification: 1, bank: 2, medical: 3, payroll: 4, custom: 5 })).toBe(15)
  })
})
