import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { classifyMail, describeCustomRules, detectImpersonation, findBlockReason, matchesKeyword, type MailRuleSettings } from './mail-rules'

const friend = { name: '陈越', address: 'chen@example.test' }

function classify(subject: string, text = '', sender = friend) {
  return classifyMail(subject, text, sender)
}

const settings: MailRuleSettings = { filtered: { bank: true, medical: true, payroll: true }, blockedKeywords: [], isSenderBlocked: () => false, customRules: 'rules-1' }

describe('verification codes and sign-in alerts', () => {
  it('catches them however they are written', () => {
    for (const [subject, text] of [
      ['您的验证码', ''], ['【某某】动态码 839201', ''], ['通知', '您的验证码是 839201，10 分钟内有效'], ['通知', '验 证 码：8 3 9 2 0 1'], ['通知', '验\u200b证\u200b码 839201'], ['通知', '验证码：Ａ８３９２０'],
      ['通知', '839201 是您的登录验证码'], ['异地登录提醒', ''], ['重置密码', ''], ['Your verification code', ''], ['Hello', 'Your code is 839 201'], ['Hello', '839201 is your one-time passcode'], ['New sign-in to your account', ''], ['Reset your password', ''], ['驗證碼', ''],
    ] as const) expect(classify(subject, text), `${subject} ${text}`).toContain('verification')
  })

  it('leaves ordinary mail that only mentions a code or a password alone', () => {
    for (const [subject, text] of [['网站需求', '登录页要加验证码功能，请报个价。'], ['会议室', '会议室在 3 楼，周五下午见。'], ['Project', 'Please add two buttons to the login page.'], ['订单 20261226', '共 40 只茶杯。']] as const) expect(classify(subject, text), subject).not.toContain('verification')
  })
})

describe('private kinds of mail', () => {
  it('recognizes banks, medical reports and payslips', () => {
    expect(classify('信用卡电子账单')).toEqual(['bank'])
    expect(classify('通知', '', { name: '客服', address: 'service@mail.cmbchina.com' })).toEqual(['bank'])
    expect(classify('Payment received')).toEqual(['bank'])
    expect(classify('体检报告已出')).toEqual(['medical'])
    expect(classify('Your lab results are ready')).toEqual(['medical'])
    expect(classify('12 月工资条')).toEqual(['payroll'])
    expect(classify('个人所得税汇算清缴')).toEqual(['payroll'])
  })

  it('needs several hints when each one alone is an everyday word', () => {
    expect(classify('转账', '麻烦转账给我')).toEqual([])
    expect(classify('银行', '银行账户余额不够，需要转账')).toEqual(['bank'])
    expect(classify('茶杯报价', '请在周五前提供报价')).toEqual([])
  })

  it('sees what is at the very end of a long mail', () => {
    expect(classify('通知', `${'正文。'.repeat(5_000)}本期账单已出`)).toEqual(['bank'])
  })

  it('remembers every kind a mail belongs to', () => {
    expect(classify('工资已发放', '工资条见附件，您的信用卡账单已出')).toEqual(['bank', 'payroll'])
  })
})

describe('describeCustomRules', () => {
  it('changes with the words and the senders, not with their order', () => {
    const rules = describeCustomRules(['离婚', '官司'], ['a@x.test', 'b@x.test'])
    expect(describeCustomRules(['官司', '离婚'], ['b@x.test', 'a@x.test'])).toBe(rules)
    expect(describeCustomRules(['官司'], ['a@x.test', 'b@x.test'])).not.toBe(rules)
    expect(describeCustomRules(['离婚', '官司'], ['a@x.test'])).not.toBe(rules)
    expect(describeCustomRules(['a'], ['b'])).not.toBe(describeCustomRules(['b'], ['a']))
  })
})

describe('findBlockReason', () => {
  const mail = { subject: '茶杯报价', text: '请提供报价', sender: friend, matched: [] }

  it('blocks when any one matching kind is still off limits', () => {
    const allowed = { ...settings, filtered: { bank: false, medical: true, payroll: true } }
    expect(findBlockReason({ ...mail, matched: ['bank'] }, settings)).toBe('bank')
    expect(findBlockReason({ ...mail, matched: ['bank'] }, allowed)).toBeNull()
    expect(findBlockReason({ ...mail, matched: ['bank', 'payroll'] }, allowed)).toBe('payroll')
    expect(findBlockReason(mail, settings)).toBeNull()
  })

  it('never lets a verification code through', () => {
    expect(findBlockReason({ ...mail, matched: ['verification'] }, { ...settings, filtered: { bank: false, medical: false, payroll: false } })).toBe('verification')
  })

  it('blocks senders and words the customer chose, in the subject or the text', () => {
    expect(findBlockReason(mail, { ...settings, isSenderBlocked: (address) => address === 'chen@example.test' })).toBe('custom')
    expect(findBlockReason(mail, { ...settings, blockedKeywords: ['报　价'] })).toBe('custom')
    expect(matchesKeyword('a', '离\u200b婚 协议', ['离婚协议'])).toBe(true)
    expect(matchesKeyword('a', 'Project X', ['project x'])).toBe(true)
    expect(matchesKeyword('a', 'b', ['  '])).toBe(false)
  })
})

describe('detectImpersonation', () => {
  it('finds a familiar name on a foreign address', () => {
    expect(detectImpersonation({ name: 'QQ邮箱安全中心', address: 'admin@mail-safe.test' }, '', '')).toBe('发件地址不是 QQ 邮箱官方的，请勿点击链接或填写密码。')
    expect(detectImpersonation({ name: '支付宝客服', address: 'a@b.test' }, '', '')).toContain('支付宝')
    expect(detectImpersonation({ name: 'Apple Support', address: 'a@b.test' }, '', '')).toContain('Apple')
    expect(detectImpersonation({ name: 'service@paypal.com', address: 'a@b.test' }, '', '')).toContain('不一致')
    expect(detectImpersonation({ name: '系统管理员', address: 'a@b.test' }, '邮箱容量已满', '请立即升级')).toContain('管理员')
  })

  it('stays quiet about real senders and people who only mention a brand', () => {
    for (const sender of [
      { name: 'QQ邮箱团队', address: '10000@qq.com' }, { name: '支付宝', address: 'service@mail.alipay.com' }, { name: '腾讯云代理商小王', address: 'wang@agent.test' }, { name: 'Apple', address: 'apple@friend.test' },
      { name: '陈越', address: 'chen@example.test' }, { name: 'IT Support', address: 'it@company.test' }, { name: 'lin@qq.com', address: 'lin@qq.com' }, { name: '支付宝', address: '' },
    ]) expect(detectImpersonation(sender, '你好', '周末一起吃饭'), sender.name).toBeNull()
  })
})

describe('random input', () => {
  it('never throws and stays quick', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 200 }), fc.string({ unit: 'binary', maxLength: 2_000 }), fc.string({ unit: 'binary', maxLength: 60 }), (subject, text, name) => {
      const sender = { name, address: `${name}@a.test` }
      findBlockReason({ subject, text, sender, matched: classifyMail(subject, text, sender) }, { ...settings, blockedKeywords: [name] })
      detectImpersonation(sender, subject, text)
    }), { numRuns: 300 })
    const started = performance.now()
    for (const part of ['验证码', '1 ', '您的', 'your code ', 'new login ', '检测到从', '如非本人操作', 'reset your password ']) classify('a', part.repeat(Math.floor(262_144 / part.length)))
    detectImpersonation({ name: '支付宝'.repeat(100), address: 'a@b.test' }, '', '')
    expect(performance.now() - started).toBeLessThan(10_000)
  })
})
