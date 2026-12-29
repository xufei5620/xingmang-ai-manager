import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { findMailTextParts, ImapProtocolError, imapText, parseImapResponse, type ImapValue } from './imap-parse'
import { collectMailbox, type ReceivedMail } from './mail-collect'
import { createFakeMailbox } from './mailbox-server.test-support'

function structure(text: string) {
  return parseImapResponse([text])[0]
}

describe('parseImapResponse', () => {
  it('reads lists, quotes, NIL and raw data', () => {
    const raw = Buffer.from('From: a')
    expect(parseImapResponse(['* 3 FETCH (UID 9 BODY[HEADER.FIELDS (FROM SUBJECT)]<0> ', raw, ' X "a \\"b\\" (c" NIL)'])).toEqual(['*', '3', 'FETCH', ['UID', '9', 'BODY[HEADER.FIELDS (FROM SUBJECT)]<0>', raw, 'X', 'a "b" (c', null]])
  })

  it('refuses unbalanced and absurdly deep input', () => {
    for (const text of ['(', ')', '"abc', '(()', '('.repeat(100_000)]) expect(() => parseImapResponse([text])).toThrow(ImapProtocolError)
  })

  it('skips only the unreadable messages in a batch of independently framed responses', async () => {
    const receivedAt = new Date('2026-12-26T12:00:00Z')
    const mails = ['Workshop', 'Missing date', 'Damaged', 'Nested', 'Delivery'].map((subject, index) => ({
      uid: index + 1, subject, receivedAt, from: 'Studio <desk@studio.test>', text: '请查收本周的安排。',
    }))
    const server = createFakeMailbox({
      mails, credential: 'fixture',
      answer(command, parameters) {
        if (command !== 'UID FETCH') return
        if (parameters.endsWith('(UID INTERNALDATE)')) {
          const dates = mails.map(({ uid }) => `* ${uid} FETCH (UID ${uid} INTERNALDATE ${uid === 2 ? 'NIL' : '"26-Dec-2026 12:00:00 +0000"'})`)
          return [...dates, 'OK dates'].join('\r\n')
        }
        if (!parameters.includes('BODYSTRUCTURE')) return
        const lines = mails.map(({ uid, subject, text }) => {
          const header = `From: Studio <desk@studio.test>\r\nSubject: ${subject}\r\n\r\n`
          const part = `("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${Buffer.from(text).toString('base64').length} 1)`
          const body = uid === 3 ? part.slice(0, -1) : uid === 4 ? '('.repeat(60) + part + ' "MIXED")'.repeat(60) : part
          return `* ${uid} FETCH (UID ${uid} BODYSTRUCTURE ${body} BODY[HEADER.FIELDS (FROM SUBJECT)]<0> {${header.length}}\r\n${header})`
        })
        return [...lines, 'OK headers'].join('\r\n')
      },
    })
    const received: ReceivedMail[] = []
    await collectMailbox({
      mailbox: { mailboxId: 'local', providerId: 'qq', address: 'fixture@qq.com', credential: 'fixture' },
      signal: new AbortController().signal, openSocket: server.openSocket, since: new Date('2026-12-26T00:00:00Z'),
      isKnown: () => false, onMail: (mail) => received.push(mail),
    })
    expect(received.map(({ subject, fullText }) => [subject, fullText])).toEqual([['Delivery', mails[4]!.text], ['Workshop', mails[0]!.text]])
    expect(server.forbidden).toEqual([])
  })

  it('limits values and bytes across all segments of one message', () => {
    const started = performance.now()
    expect(parseImapResponse(['* 1 FETCH (UID 1 FLAGS (' + 'x '.repeat(20_000) + '))'])).toEqual([])
    const literal = Buffer.alloc(512 * 1024)
    expect(parseImapResponse(['* 1 FETCH (UID 1 BODY[1] ', literal, ' BODY[2] ', literal, ')'])).toEqual([])
    expect(parseImapResponse(['* 1 FETCH (UID 1 BODYSTRUCTURE NIL)'])).toEqual([])
    expect(parseImapResponse(['* 2 FETCH (UID 2)'])[3]).toEqual(['UID', '2'])
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('drops incomplete body descriptions but keeps a readable sibling at its original position', () => {
    const partial = '("TEXT" "PLAIN")'
    const html = '("TEXT" "HTML" NIL NIL NIL "8BIT" 60 3)'
    expect(parseImapResponse(['* 1 FETCH (UID 1 BODYSTRUCTURE)'])).toEqual([])
    expect(parseImapResponse([`* 1 FETCH (UID 1 BODYSTRUCTURE ${partial})`])).toEqual([])
    const parts = findMailTextParts(structure(`(${partial}${html} "ALTERNATIVE")`))
    expect(parts.map(({ section }) => section)).toEqual(['2'])
  })

  it('collects the readable alternative when the preferred version cannot be decoded', async () => {
    const server = createFakeMailbox({
      credential: 'fixture',
      mails: [{
        uid: 8, subject: '会议通知', receivedAt: new Date('2026-12-26T12:00:00Z'), from: 'Desk <desk@studio.test>',
        text: '\ufffd'.repeat(50), html: '<p>会议改到三楼。</p>',
      }],
    })
    const texts: string[] = []
    await collectMailbox({
      mailbox: { mailboxId: 'local', providerId: 'qq', address: 'fixture@qq.com', credential: 'fixture' },
      signal: new AbortController().signal, openSocket: server.openSocket, since: new Date('2026-12-26T00:00:00Z'),
      isKnown: () => false, onMail: (mail) => texts.push(mail.fullText),
    })
    expect(texts).toEqual(['会议改到三楼。'])
    expect(server.commands.filter((command) => command.includes('BODY.PEEK['))).toHaveLength(3)
  })

  it('bounds arbitrary FETCH data without rejecting the next response', () => {
    const pieces = fc.array(fc.oneof(fc.constantFrom('(', ')', '"', '\\', ' ', 'NIL', 'TEXT', 'HTML', 'ATTACHMENT', 'CHARSET'), fc.string()), { maxLength: 100 })
    fc.assert(fc.property(pieces, fc.uint8Array({ maxLength: 500 }), fc.nat(80), (tokens, bytes, depth) => {
      const started = performance.now()
      const values = parseImapResponse([`* 4 FETCH (UID 4 BODYSTRUCTURE ${'('.repeat(depth)}${tokens.join(' ')}`, Buffer.from(bytes), `${')'.repeat(depth)})`])
      const list = values[3]
      const parts = findMailTextParts(Array.isArray(list) ? list[3] : undefined)
      expect(parts.length).toBeLessThanOrEqual(2)
      for (const part of parts) expect(part.section).toMatch(/^\d{1,3}(\.\d{1,3}){0,40}$/)
      expect(parseImapResponse(['* 5 FETCH (UID 5)'])[3]).toEqual(['UID', '5'])
      expect(performance.now() - started).toBeLessThan(1_000)
    }), { numRuns: 300 })
  })

  it('either parses or throws its own error, whatever the server sends', () => {
    const text = fc.array(fc.oneof(fc.constantFrom('(', ')', '"', '\\', ' ', '[', ']', 'NIL', 'TEXT', 'PLAIN', '{3}'), fc.string({ maxLength: 5 })), { maxLength: 60 }).map((parts) => parts.join(''))
    fc.assert(fc.property(fc.array(fc.oneof(text, fc.uint8Array({ maxLength: 10 }).map((bytes) => Buffer.from(bytes))), { maxLength: 6 }), (segments) => {
      try {
        const values = parseImapResponse(segments)
        for (const value of values) findMailTextParts(value)
        imapText(values[0])
      } catch (error) {
        expect(error).toBeInstanceOf(ImapProtocolError)
      }
    }), { numRuns: 800 })
  })
})

describe('findMailTextParts', () => {
  const plain = '("TEXT" "PLAIN" ("CHARSET" "gb2312") NIL NIL "BASE64" 400 5)'
  const html = '("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "QUOTED-PRINTABLE" 900 20)'

  it('finds the text of a simple mail', () => {
    expect(findMailTextParts(structure(plain))).toEqual([{ section: '1', kind: 'plain', charset: 'gb2312', encoding: 'base64', size: 400 }])
  })

  it('defaults only a NIL transfer encoding to 7bit', () => {
    const body = (encoding: string) => structure(plain.replace('"BASE64"', encoding))
    expect(findMailTextParts(body('NIL'))).toMatchObject([{ section: '1', encoding: '7bit', size: 400 }])
    for (const invalid of ['""', '"  "', '()']) expect(findMailTextParts(body(invalid))).toEqual([])
    expect(findMailTextParts(body('"NIL"'))[0]?.encoding).toBe('nil')
  })

  it('distinguishes a zero size from an absent or invalid octet count in a child', () => {
    for (const size of ['NIL', '-2', '4.5', '1e2', 'bad', '12345678901234567890']) {
      const nested = structure(`(${plain.replace('400', size)}${html} "ALTERNATIVE")`)
      expect(findMailTextParts(nested).map(({ section }) => section), size).toEqual(['2'])
    }
    expect(findMailTextParts(structure(plain.replace('400', '0')))[0]?.size).toBe(0)
  })

  it('numbers nested parts and leaves attachments alone', () => {
    const attachment = '("TEXT" "PLAIN" ("NAME" "a.txt") NIL NIL "BASE64" 90000 9 NIL ("ATTACHMENT" ("FILENAME" "a.txt")) NIL)'
    const parts = findMailTextParts(structure(`(${attachment}(${plain}${html} "ALTERNATIVE")("IMAGE" "PNG" NIL NIL NIL "BASE64" 12345) "MIXED")`))
    expect(parts.map(({ section, kind }) => [section, kind])).toEqual([['2.1', 'plain'], ['2.2', 'html']])
  })

  it('prefers the page when the plain version is only a stub', () => {
    expect(findMailTextParts(structure(`(${plain.replace('400', '40')}${html} "ALTERNATIVE")`)).map(({ kind }) => kind)).toEqual(['html', 'plain'])
  })

  it('finds nothing in a mail that is only a picture', () => {
    expect(findMailTextParts(structure('("IMAGE" "PNG" NIL NIL NIL "BASE64" 12345)'))).toEqual([])
    expect(findMailTextParts(undefined)).toEqual([])
  })

  it('never selects a named file or the children of an attached multipart', () => {
    const named = '("TEXT" "PLAIN" ("NAME" "minutes (final).txt") NIL NIL "7BIT" 150 1)'
    const inline = '("TEXT" "PLAIN" NIL NIL NIL "BASE64" 160 2 NIL ("INLINE" ("FILENAME*0*" "utf-8\'\'notes%20") ) NIL)'
    const bundle = `(${html} "MIXED" NIL ("ATTACHMENT" ("FILENAME" "archive")))`
    const parts = findMailTextParts(structure(`(${named}${inline}${bundle}${plain} "MIXED")`))
    expect(parts.map(({ section }) => section)).toEqual(['4'])
  })

  it('keeps section numbers usable and bounds the work even for a pre-parsed structure', () => {
    const text = structure(plain)
    const wide = Array.from({ length: 999 }, () => ['IMAGE', 'PNG'])
    expect(findMailTextParts([...wide, text, 'MIXED'])).toEqual([])
    let nested: ImapValue = text
    for (let level = 0; level < 10_000; level += 1) nested = [nested, 'MIXED']
    expect(findMailTextParts(nested)).toEqual([])
  })
})
