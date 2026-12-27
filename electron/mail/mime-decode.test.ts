import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { decodeCharset, decodeHeaderText, decodeMailPart, decodeTransferEncoding, parseMailHeader, parseMailSender, trimToLength } from './mime-decode'

const gbk = { 你: [0xc4, 0xe3], 好: [0xba, 0xc3] }
const nihaoGbk = Buffer.from([...gbk.你, ...gbk.好])

function latin1(text: string): string {
  return Buffer.from(text, 'utf8').toString('latin1')
}

describe('decodeCharset', () => {
  it('reads the charsets Chinese mail is written in', () => {
    for (const name of ['gb2312', 'GBK', 'gb18030', '"cp936"', 'x-gbk']) expect(decodeCharset(nihaoGbk, name)).toBe('你好')
    expect(decodeCharset(Buffer.from([0xa7, 0x41, 0xa6, 0x6e]), 'Big5')).toBe('你好')
    expect(decodeCharset(Buffer.from('你好'), 'UTF8')).toBe('你好')
  })

  it('guesses strictly when the charset is missing, wrong or unknown', () => {
    expect(decodeCharset(Buffer.from('你好'), null)).toBe('你好')
    expect(decodeCharset(nihaoGbk, null)).toBe('你好')
    expect(decodeCharset(nihaoGbk, 'us-ascii')).toBe('你好')
    expect(decodeCharset(nihaoGbk, 'no-such-charset')).toBe('你好')
  })

  it('still takes UTF-8 for UTF-8 when the last character was cut in half', () => {
    expect(decodeCharset(Buffer.from('你好').subarray(0, 5), null)).toBe('你')
  })
})

describe('decodeTransferEncoding', () => {
  it('reads quoted-printable with soft line breaks and keeps broken escapes', () => {
    expect(decodeTransferEncoding(Buffer.from('=E4=BD=A0=\r\n=E5=A5=BD=  \n!'), 'Quoted-Printable').toString()).toBe('你好!')
    expect(decodeTransferEncoding(Buffer.from('1=2 a=ZZ b='), 'quoted-printable').toString()).toBe('1=2 a=ZZ b')
  })

  it('reads folded base64 and leaves the rest alone', () => {
    expect(decodeMailPart(Buffer.from('5L2g\r\n5aW9'), { charset: 'utf-8', encoding: 'BASE64' })).toBe('你好')
    expect(decodeTransferEncoding(Buffer.from('a=3D'), '8bit').toString()).toBe('a=3D')
  })
})

describe('decodeHeaderText', () => {
  it('joins a character that was split over two encoded words', () => {
    const [first, second] = [Buffer.from('你好').subarray(0, 4), Buffer.from('你好').subarray(4)]
    expect(decodeHeaderText(`=?utf-8?B?${first.toString('base64')}?= \t=?UTF-8?B?${second.toString('base64')}?=`)).toBe('你好')
  })

  it('keeps plain text around encoded words and reads several charsets in one line', () => {
    expect(decodeHeaderText(`Re: =?gb2312?B?${nihaoGbk.toString('base64')}?= =?utf-8?Q?_a=5Fb?= end`)).toBe('Re: 你好 a_b end')
  })

  it('reads headers sent as raw bytes', () => {
    expect(decodeHeaderText(latin1('你好'))).toBe('你好')
    expect(decodeHeaderText(nihaoGbk.toString('latin1'))).toBe('你好')
  })
})

describe('parseMailHeader', () => {
  it('reads the sender and a folded subject', () => {
    const header = Buffer.from(`From: =?utf-8?B?${Buffer.from('陈越').toString('base64')}?= <Chen@Example.com>\r\nSubject: =?utf-8?B?${Buffer.from('客房茶杯').toString('base64')}?=\r\n =?utf-8?B?${Buffer.from('采购咨询').toString('base64')}?=\r\n\r\n`)
    expect(parseMailHeader(header)).toEqual({ sender: { name: '陈越', address: 'chen@example.com' }, subject: '客房茶杯采购咨询' })
  })

  it('is not fooled by commas and brackets inside quotes', () => {
    expect(parseMailSender('"Keller, Mia <boss@bank.test>" <mia@mag.test>, other@x.test')).toEqual({ name: 'Keller, Mia <boss@bank.test>', address: 'mia@mag.test' })
    expect(parseMailSender('mia@mag.test (Mia Keller)')).toEqual({ name: 'Mia Keller', address: 'mia@mag.test' })
    expect(parseMailSender('')).toEqual({ name: '未知发件人', address: '' })
  })

  it('drops characters that reorder or hide text', () => {
    expect(parseMailSender(`"${latin1('支\u200b付\u202e宝')}" <a@b.test>`).name).toBe('支付宝')
    expect(parseMailHeader(Buffer.from('X: 1\r\n\r\n'))).toEqual({ sender: { name: '未知发件人', address: '' }, subject: '无标题' })
  })
})

describe('random input', () => {
  const bytes = fc.uint8Array({ maxLength: 400 }).map((value) => Buffer.from(value))
  const words = fc.array(fc.oneof(fc.constantFrom('=?utf-8?B?', '=?gb2312?Q?', '?=', '=', '\r\n ', '"', '<', '>', '(', ')', ',', 'From:', 'Subject:', '\\'), fc.string({ maxLength: 8 })), { maxLength: 60 }).map((parts) => parts.join(''))

  it('never throws and never returns invisible characters', () => {
    fc.assert(fc.property(fc.oneof(bytes, words.map((text) => Buffer.from(text, 'latin1'))), (header) => {
      const { sender, subject } = parseMailHeader(header)
      expect(`${sender.name}${sender.address}${subject}`).not.toMatch(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e]/)
      expect(subject.length).toBeLessThanOrEqual(Math.max(header.length, '无标题'.length))
    }), { numRuns: 400 })
  })

  it('decodes any bytes with any encoding and charset', () => {
    fc.assert(fc.property(bytes, fc.oneof(fc.string({ maxLength: 12 }), fc.constantFrom('gbk', 'utf-8', 'big5', 'iso-2022-jp', 'utf-16')), fc.constantFrom('base64', 'quoted-printable', '7bit', '', 'x'), (value, charset, encoding) => {
      expect(typeof decodeMailPart(value, { charset, encoding })).toBe('string')
    }), { numRuns: 400 })
  })

  it('gives back what was encoded', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 60 }), (text) => {
      const encoded = Buffer.from(text, 'utf8')
      const quoted = [...encoded].map((byte) => `=${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('')
      expect(decodeTransferEncoding(Buffer.from(quoted), 'quoted-printable').equals(encoded)).toBe(true)
      expect(decodeTransferEncoding(Buffer.from(encoded.toString('base64')), 'base64').equals(encoded)).toBe(true)
    }))
  })

  it('stays quick on input made to be slow', () => {
    const started = performance.now()
    decodeHeaderText('=?'.repeat(100_000))
    decodeHeaderText('=?a?B?'.repeat(50_000))
    parseMailSender('<"('.repeat(100_000))
    decodeTransferEncoding(Buffer.from('='.repeat(500_000)), 'quoted-printable')
    decodeTransferEncoding(Buffer.from(`=${' '.repeat(500_000)}x`), 'quoted-printable')
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it('never cuts an emoji in half', () => {
    expect(trimToLength('a😀b', 2)).toBe('a')
    expect(trimToLength('a😀b', 3)).toBe('a😀')
  })
})
