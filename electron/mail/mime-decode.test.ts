import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { collectMailbox } from './mail-collect'
import { createFakeMailbox } from './mailbox-server.test-support'
import { cleanHtmlText, cleanPlainText, splitMailParagraphs } from './mail-text'
import { decodeCharset, decodeHeaderText, decodeMailPart, decodeTransferEncoding, parseMailHeader, parseMailSender, trimToLength, tryDecodeMailPart } from './mime-decode'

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

describe('tryDecodeMailPart', () => {
  it('allows folded encodings, unknown charset detection and a genuinely empty body', () => {
    expect(tryDecodeMailPart(Buffer.from('5L2g\r\n5aW9'), { charset: 'utf-8', encoding: 'BASE64' }, false)).toBe('你好')
    expect(tryDecodeMailPart(Buffer.from('=E4=BD=A0=\r\n=E5=A5=BD'), { charset: 'utf8', encoding: 'quoted-printable' }, false)).toBe('你好')
    expect(tryDecodeMailPart(nihaoGbk, { charset: 'bogus', encoding: '8bit' }, false)).toBe('你好')
    expect(tryDecodeMailPart(Buffer.alloc(0), { charset: null, encoding: '7bit' }, false)).toBe('')
    expect(tryDecodeMailPart(Buffer.from('\ufffd'), { charset: 'utf8', encoding: '8bit' }, false)).toBeNull()
  })

  it('only tolerates a cut final character or encoding when the download was capped', () => {
    for (const [encoding, bytes] of [
      ['8bit', Buffer.from('a你').subarray(0, 3)],
      ['base64', Buffer.from('YQ')],
      ['quoted-printable', Buffer.from('a=E')],
    ] as const) {
      const part = { charset: 'utf8', encoding }
      expect(tryDecodeMailPart(bytes, part, false), encoding).toBeNull()
      expect(tryDecodeMailPart(bytes, part, true), encoding).toBe('a')
    }
    for (const [encoding, raw] of [['base64', 'Y!Q='], ['quoted-printable', 'a=ZZb'], ['unsupported', 'abc']]) {
      expect(tryDecodeMailPart(Buffer.from(raw), { charset: 'utf8', encoding }, true), encoding).toBeNull()
    }
    expect(tryDecodeMailPart(Buffer.alloc(512 * 1024, 65), { charset: 'utf8', encoding: '8bit' }, false)?.length).toBe(256 * 1024)
  })

  it('does not collect same-length corrupt data as a readable or empty message', async () => {
    const mails = ['one', 'two', 'bad', 'abc', ''].map((text, index) => ({
      uid: index + 1, text, subject: 'Fixture', receivedAt: new Date('2026-12-26T12:00:00Z'), from: 'a@example.test',
    }))
    const server = createFakeMailbox({
      mails, credential: 'fixture',
      answer(command, parameters) {
        if (command !== 'UID FETCH' || !parameters.includes('BODY.PEEK[1]')) return
        const uid = Number(parameters.split(' ')[0])
        const damaged = ['!!!!', 'YWJ!', 'Yf9i'][uid - 1]
        if (damaged) return `* ${uid} FETCH (UID ${uid} BODY[1]<0> {4}\r\n${damaged})\r\nOK done`
      },
    })
    const received: string[] = []
    const collected = await collectMailbox({
      mailbox: { mailboxId: 'local', providerId: 'qq', address: 'fixture@qq.com', credential: 'fixture' },
      signal: new AbortController().signal, openSocket: server.openSocket, since: new Date('2026-12-26T00:00:00Z'),
      isKnown: () => false, onMail: ({ fullText }) => received.push(fullText),
    })
    expect(received).toEqual(['', 'abc'])
    expect(collected.skipped).toBe(3)
    expect(server.forbidden).toEqual([])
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
  it('reads only the requested header block and bounds oversized responses before decoding', () => {
    expect(parseMailHeader(Buffer.from('From: a@studio.test\r\n\r\nSubject: body line')).subject).toBe('无标题')
    const header = Buffer.from(`From: ${'a'.repeat(200)}@studio.test\r\nSubject: ${'A'.repeat(512 * 1024)}`)
    const { subject, sender } = parseMailHeader(header)
    expect(subject.length).toBeGreaterThan(300)
    expect(subject.length).toBeLessThanOrEqual(16 * 1024)
    expect(sender.name.length).toBeLessThanOrEqual(100)
    expect(sender.address).toBe(`${'a'.repeat(200)}@studio.test`)
  })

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

describe('synthetic inbox', () => {
  // 这里喂的是 IMAP 实际交给解码器的两段原始数据，附件和正文的选择另在 imap-parse 里测。
  const examples: [subject: string, body: string | Buffer, expected: string, encoding?: string, charset?: string, html?: boolean][] = [
    ['会议改期', '改到下周二下午 3 点。', '下周二'],
    ['确认收货', '包裹已放到前台。', '前台', '8BIT', 'x-unknown'],
    ['Re: 询价', nihaoGbk, '你好', '8BIT', 'GB2312'],
    ['报价确认', nihaoGbk, '你好', '8BIT', 'bogus'],
    ['=?UTF-8?Q?Re=3A_quote?=', 'Price=3A 50=\r\n USD', 'Price: 50 USD', 'quoted-printable'],
    ['Print proof', 'Pages =ZZ 3-5=', 'Pages =ZZ 3-5', 'quoted-printable'],
    ['寄样地址', '5L2g\r\n5aW9', '你好', 'BASE64'],
    ['晚班交接', '%%%!!!', '', 'BASE64'],
    ['重新确认预约', Buffer.from([0xff, 0x20, 0xfe]), '', '8bit', 'utf-8'],
    ['=?gbk?B?unfinished', 'See attached.', 'See attached.'],
    ['进度\r\n 更新', '已完工\u200b，待验收。', '已完工，待验收。'],
    ['手册'.repeat(3_000), '请查阅新版手册。', '新版手册'],
    ['', '周五前寄出。', '周五前寄出'],
    ['Transport', Buffer.from([0xff, 0xfe, 0x4f, 0, 0x4b, 0]), 'OK', 'binary', 'utf-16le'],
    ['校样', Buffer.from('尾字').subarray(0, 5), '尾', '8bit', 'us-ascii'],
    ['展会', '<p>展位&nbsp;B2</p><!--', '展位 B2', '8bit', 'utf-8', true],
    ['Invitation', '<style>small{}</style><p>Fri &#49; pm</p>', 'Fri 1 pm', '8bit', 'utf-8', true],
    ['日程安排', '<a href="https://events.test/r?id=12">查看安排</a>', '查看安排[链接：events.test]', '8bit', 'utf-8', true],
    ['样品清单', '<table><tr><td>杯子</td><td>40</td></tr>', '杯子 40', '8bit', 'utf-8', true],
    ['库存提醒', '<div hidden>旧版</div><p>仅剩两件</p>', '仅剩两件', '8bit', 'utf-8', true],
    ['简报', '本月简报<p title="未收口', '本月简报', '8bit', 'utf-8', true],
  ]

  it.each(examples)('reads message %# within one second', (topic, body, expected, encoding = '8bit', charset = 'utf-8', html = false) => {
    const started = performance.now()
    const header = parseMailHeader(Buffer.from(`From: Dispatch <desk@studio.test>\r\nSubject: ${topic}\r\n\r\n`))
    const decoded = decodeMailPart(typeof body === 'string' ? Buffer.from(body) : body, { encoding, charset })
    const { text } = html ? cleanHtmlText(decoded) : cleanPlainText(decoded)
    expect(header.sender.address).toBe('desk@studio.test')
    expect(header.subject.length).toBeGreaterThan(0)
    if (expected) expect(text).toContain(expected)
    else expect(text).toBe('')
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe('random input', () => {
  const bytes = fc.uint8Array({ maxLength: 400 }).map((value) => Buffer.from(value))

  it('respects the body byte limit even if extra data arrived', () => {
    const bytes = Buffer.alloc(512 * 1024, 65)
    expect(decodeMailPart(bytes, { encoding: '8bit', charset: 'utf-8' }).length).toBe(256 * 1024)
  })

  it('bounds decoded mail, folded headers and paragraphs within one second per message', () => {
    fc.assert(fc.property(bytes, fc.string({ maxLength: 100 }), fc.constantFrom('base64', 'quoted-printable', '8bit'), fc.nat(700), (data, charset, encoding, count) => {
      const unit = data.toString('latin1') + '\r\n '
      const raw = Buffer.from(unit.repeat(count), 'latin1')
      const header = Buffer.concat([Buffer.from('Subject: '), raw])
      const started = performance.now()
      const { subject } = parseMailHeader(header)
      const decoded = decodeMailPart(raw, { encoding, charset })
      const { text } = cleanHtmlText(decoded)
      expect(subject.length).toBeLessThanOrEqual(16 * 1024)
      expect(decoded.length).toBeLessThanOrEqual(256 * 1024)
      expect(splitMailParagraphs(text).length).toBeLessThanOrEqual(300)
      expect(performance.now() - started).toBeLessThan(1_000)
    }), { numRuns: 150 })
  })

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
      const strict = tryDecodeMailPart(value, { charset, encoding }, false)
      expect(strict === null || typeof strict === 'string').toBe(true)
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
