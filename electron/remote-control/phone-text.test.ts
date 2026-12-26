import { describe, expect, it } from 'vitest'
import { looksDeceptive, toApprovalText, toPhoneText, withoutLinks, type PhoneTextOptions } from './phone-text'
import { repeatedRequestNumber, requestNumber } from './request-number'

const options: PhoneTextOptions = { secrets: ['SampleSecret123456'], homeDirectory: 'C:\\Users\\sample', platform: 'win32' }

describe('text sent to the phone', () => {
  it.each([
    ['已写入 C:\\Users\\sample\\Desktop\\report.docx。', '已写入 report.docx。'],
    ['见 D:\\work\\客户 资料\\合同.pdf', '见 合同.pdf'],
    ['见 \\\\nas\\share\\a\\b.txt', '见 b.txt'],
    ['见 /Users/sample/app/main.ts', '见 main.ts'],
    ['见 /home/sample/app/main.ts，已改', '见 main.ts，已改'],
    ['见 ~/notes/todo.md', '见 todo.md'],
    ['打开 D:/work/app/index.html 查看', '打开 index.html 查看'],
  ])('keeps only the file name of %s', (text, expected) => {
    expect(toPhoneText(text, options)).toBe(expected)
  })

  it('leaves links and relative names alone', () => {
    const text = '见 https://example.com/home/a 和 src/app.ts'
    expect(toPhoneText(text, options)).toBe(text)
  })

  it('hides keys and the channel secret', () => {
    const text = toPhoneText('密钥是 sk-abcdefghijklmnopqrstuvwxyz123456 和 SampleSecret123456', options)
    expect(text).not.toContain('abcdefghijklmnop')
    expect(text).not.toContain('SampleSecret')
  })

  it('refuses to rewrite the wording of something to approve', () => {
    expect(toApprovalText('npm run build', options)).toBe('npm run build')
    expect(toApprovalText('curl -H "Authorization: Bearer abcdefghijklmnopqrstuv" https://example.com', options)).toBeNull()
  })

  it.each(['rm a\u202eb', 'echo 1\u200b2', `npm test${' '.repeat(60)}&& del x`, 'a\n\n\n\n\nb', 'a\rb'])('spots text that shows differently from what it does: %j', (text) => {
    expect(looksDeceptive(text)).toBe(true)
  })

  it('accepts ordinary multi-line commands', () => {
    expect(looksDeceptive('npm test\r\nnpm run build\n\necho 完成')).toBe(false)
  })

  it('drops payment links from what the site said', () => {
    expect(withoutLinks('余额不足，请前往 https://example.com/topup?x=1 充值')).toBe('余额不足，请前往 充值')
  })
})

describe('request numbers', () => {
  it('stays the same for one message and differs for every other', () => {
    const number = requestNumber('feishu', 'ou_a', 'm1')
    expect(requestNumber('feishu', 'ou_a', 'm1')).toBe(number)
    const others = [requestNumber('weixin', 'ou_a', 'm1'), requestNumber('feishu', 'ou_b', 'm1'), requestNumber('feishu', 'ou_a', 'm2'), repeatedRequestNumber('feishu', 'ou_a', 'm1')]
    expect(new Set([number, ...others]).size).toBe(5)
    expect(number).toMatch(/^[A-Za-z0-9-]{1,64}$/)
    expect(number).not.toContain('ou_a')
  })
})
