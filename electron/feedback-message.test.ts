import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createBundleRedactor } from './diagnostic-bundle/redactor'
import { buildFeedbackMessage, feedbackMessageTypes, hasFeedbackDescription, isFeedbackMessageType } from './feedback-message'

describe('hasFeedbackDescription', () => {
  const redactor = createBundleRedactor({
    userHome: '/home/fixture', codexHome: '/home/fixture/.codex', identityNames: [], secrets: ['fixtureValue'],
  })

  it.each([
    'API Key: 无法新建', 'API Key：无法新建', '验证码：提示已过期', '密钥：额度用完了',
    '忘记登录密码 abc@qq.com', '忘记密码：账号 abc@qq.com', '重置密钥 abc@qq.com',
    '忘记密码！abc@qq.com', '忘记密码~ abc@qq.com', '忘记密码~',
  ])('retains the support request after filtering %s', (text) => {
    const shown = redactor.text(text)
    expect(shown).toBe(text.replace('abc@qq.com', 'a***@qq.com'))
    expect(redactor.isClean(shown)).toBe(true)
    expect(hasFeedbackDescription(shown)).toBe(true)
  })

  it.each([
    '/home/fixture', '问题描述：/home/fixture', '/home/fixture/.codex', '/home/fixture/private.txt',
    '账号：abc@qq.com', '邮箱地址：abc@qq.com', 'Email: abc@qq.com', '手机号码：fixtureValue',
    '手机号：fixtureValue', 'Phone number: fixtureValue', 'Verification code: fixtureValue',
    '登录密码：fixtureValue', '授权码：fixtureValue', '令牌：fixtureValue', 'API Key: fixtureValue',
    '忘记登录密码：fixtureValue', '忘记密码：fixtureValue abc@qq.com', '重置密钥=fixtureValue',
  ])('rejects a field or path alone after filtering %s', (text) => {
    const shown = redactor.text(text)
    expect(shown).not.toMatch(/fixture|abc@/)
    expect(hasFeedbackDescription(shown)).toBe(false)
    expect(hasFeedbackDescription('一直无法登录，' + shown)).toBe(true)
  })

  it.each(['忘记密码', '找回密码', '重置密码', '修改密码'])('distinguishes a request for %s from a masked assignment', (request) => {
    for (const suffix of ['', '~', ' a***@example.invalid', '，邮箱：[REDACTED_EMAIL]', '，账号：[USER]']) {
      expect(hasFeedbackDescription(request + suffix), suffix).toBe(true)
    }
    for (const assignment of ['：[REDACTED]', ': [REDACTED]', ' = ***', '：“[已隐去]”']) {
      expect(hasFeedbackDescription(request + assignment), assignment).toBe(false)
    }
    expect(hasFeedbackDescription('邮箱：a***@example.invalid ' + request)).toBe(true)
    expect(hasFeedbackDescription(request + '验证码：[REDACTED]')).toBe(false)
  })

  it('does not count headings, field names or masked values as the problem', () => {
    for (const text of [
      '关于短信验证码：[REDACTED]', '授权码：[REDACTED]', 'token=[REDACTED]', 'Authorization: Bearer [REDACTED]',
      '问题描述：\n[IP]、[USER] [MEDIA]！', '反馈内容：[ABSOLUTE_PATH]/[文件].txt', '邮箱：v***@example.invalid',
      '登录验证码：[REDACTED]；密钥：[REDACTED]\n[TRUNCATED]', '{"access_token":"[REDACTED]"}',
      '关于邮箱授权码：[REDACTED]', '图形验证码：[REDACTED]', '我的 API Key：[REDACTED]', '留言反馈 · 遇到问题\n[REDACTED]',
    ]) expect(hasFeedbackDescription(text), text).toBe(false)
  })

  it('rejects masked account fields without discarding a problem stated alongside them', () => {
    for (const field of ['用户密码', '当前密码', '重复密码', '我的新密码', '账号密码', '设备验证码', '客户的验证码', '电子邮箱']) {
      const line = field + '：[REDACTED]'
      expect(hasFeedbackDescription(line), field).toBe(false)
      expect(hasFeedbackDescription('一直无法登录，' + line), field).toBe(true)
    }
    expect(hasFeedbackDescription('电子邮箱：a***@example.invalid')).toBe(false)
  })

  it('keeps a sentence that ends in a field name before a mask', () => {
    for (const text of ['收不到验证码：[REDACTED]', '重置密码失败：[REDACTED]', 'Cannot refresh token: [REDACTED]', '验证码：[REDACTED]，点了没有反应']) {
      expect(hasFeedbackDescription(text), text).toBe(true)
    }
  })

  it('recognizes a surviving problem on either side of masked fields with random inputs', () => {
    const field = fc.constantFrom('关于验证码：', '登录验证码：', '问题描述：', '令牌：', 'API Key: ', 'password=', '')
    const mask = fc.constantFrom('[REDACTED]', '[REDACTED_URL]', '[REDACTED_EMAIL]', '[已隐去]', '[CODEX_HOME]', '[IP]', '[USER]', '[MEDIA]', '[TRUNCATED]',
      '[ABSOLUTE_PATH]', '[文件].txt', '%USERPROFILE%', '~', 'a***@qq.com')
    fc.assert(fc.property(fc.array(fc.tuple(field, mask, fc.constantFrom('\n', '，', '；', ' ')), { minLength: 1 }), (entries) => {
      const text = entries.flat().join('')
      expect(hasFeedbackDescription(text)).toBe(false)
      expect(hasFeedbackDescription('收不到验证码：' + text)).toBe(true)
      expect(hasFeedbackDescription(text + '\n点击登录没反应')).toBe(true)
    }))
  })
})

describe('buildFeedbackMessage', () => {
  it('puts the type, what the customer wrote and who they are in one block, then the report', () => {
    expect(buildFeedbackMessage({
      type: 'bug',
      description: '  点「打开」后终端闪一下就关了 \n',
      contact: ' wx-yoyo ',
      identity: '账号 yoyo（ID 7） · 星芒AI管理工具 0.2.19 · Windows',
      lastFailure: '最近一次出错：14:37 打开 Codex：没有写入权限',
      report: '[report]',
    })).toBe([
      '留言反馈 · 遇到问题',
      '点「打开」后终端闪一下就关了',
      '联系方式：wx-yoyo',
      '账号 yoyo（ID 7） · 星芒AI管理工具 0.2.19 · Windows',
      '最近一次出错：14:37 打开 Codex：没有写入权限',
      '',
      '[report]',
    ].join('\n'))
  })

  it('leaves out an empty contact and the report when it is not attached', () => {
    expect(buildFeedbackMessage({ type: 'idea', description: '想要深色图标', contact: '  ' })).toBe('留言反馈 · 功能建议\n想要深色图标')
    expect(buildFeedbackMessage({ type: 'other', description: '想要深色图标' })).toBe('留言反馈 · 其他\n想要深色图标')
  })

  it('says at the end that the report could not be made, so support does not take it for an unticked box', () => {
    expect(buildFeedbackMessage({ type: 'bug', description: '打不开', contact: '', reportMissing: true })).toBe('留言反馈 · 遇到问题\n打不开\n反馈报告：本次未能生成')
  })

  it('masks a key the customer pasted into the description', () => {
    const text = buildFeedbackMessage({ type: 'other', description: '我的 key 是 sk-abcdefghijklmnopqrstuvwxyz0123456789', contact: '' })
    expect(text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789')
  })

  it('protects the identity, contact and attached report along with the description', () => {
    const shown = buildFeedbackMessage({
      type: 'bug',
      description: '打开软件失败',
      contact: 'visitor@example.invalid',
      identity: '账号 member@example.invalid · Windows',
      lastFailure: '最近一次出错：授权失败',
      report: '运行日志：token=reportMarker',
    })
    expect(shown).toContain('打开软件失败')
    expect(shown).toContain('授权失败')
    expect(shown).not.toMatch(/visitor@|member@|reportMarker/)
  })

  it('keeps a regular WeChat contact but masks email for every report choice with random inputs', () => {
    fc.assert(fc.property(fc.nat(), (n) => {
      for (const attachment of [{}, { report: '报告' }, { reportMissing: true }]) {
        const message = (contact: string) => buildFeedbackMessage({ type: 'bug', description: '打不开', contact, ...attachment })
        expect(message(`wx-test${n}`)).toContain(`联系方式：wx-test${n}`)
        const email = `visitor${n}@example.invalid`
        const shown = message(email)
        expect(shown).not.toContain(email)
        expect(shown).toContain('联系方式：v***@example.invalid')
      }
    }))
  })
})

describe('feedbackMessageTypes', () => {
  it('offers the three types in the order the form shows them', () => {
    expect(feedbackMessageTypes).toEqual([
      { value: 'bug', label: '遇到问题' },
      { value: 'idea', label: '功能建议' },
      { value: 'other', label: '其他' },
    ])
  })

  it('accepts only those three values, not a label or an inherited key', () => {
    expect(feedbackMessageTypes.every((entry) => isFeedbackMessageType(entry.value))).toBe(true)
    for (const value of ['遇到问题', 'Bug', 'constructor', 'toString', '', undefined, null, 1]) {
      expect(isFeedbackMessageType(value)).toBe(false)
    }
  })
})
