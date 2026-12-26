import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { findMailTextParts, ImapProtocolError, imapText, parseImapResponse } from './imap-parse'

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
})
