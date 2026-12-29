import fc from 'fast-check'
import { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allowedMailCommands, MailConnectionError, openMailSession, type OpenMailSessionOptions } from './imap-session'
import { createFakeMailbox, type FakeMailbox, type FakeMailboxOptions } from './mailbox-server.test-support'
import { decodeMailPart, parseMailHeader } from './mime-decode'

const receivedAt = new Date('2026-12-26T03:20:00Z')
const mails = [
  { uid: 11, receivedAt, from: '陈越 <chen@example.test>', subject: '客房茶杯采购咨询', text: '请在周五下班前提供报价。' },
  { uid: 12, receivedAt: new Date('2026-12-26T05:00:00Z'), from: 'mia@mag.test', subject: 'Hello', text: 'plain', html: '<p>网页</p>' },
]

function createMailbox(options: Partial<FakeMailboxOptions> = {}): FakeMailbox {
  return createFakeMailbox({ mails: [...mails], credential: 'code-123456', ...options })
}

function open(mailbox: FakeMailbox, options: Partial<OpenMailSessionOptions> = {}) {
  return openMailSession({ host: 'imap.qq.com', loginNames: ['lin@qq.com'], credential: 'code-123456', needsClientId: false, signal: new AbortController().signal, openSocket: mailbox.openSocket, ...options })
}

async function failureOf(work: Promise<unknown>): Promise<string> {
  const error = await work.then(() => null, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(MailConnectionError)
  return (error as MailConnectionError).failure
}

afterEach(() => { vi.useRealTimers() })

describe('reading a mailbox', () => {
  it('reads dates, headers and text without ever changing the mailbox', async () => {
    const mailbox = createMailbox()
    const session = await open(mailbox, { needsClientId: true })
    expect(session.uidValidity).toBe('7')
    expect(await session.searchSince(new Date('2026-12-25T00:00:00Z'))).toEqual([12, 11])
    expect((await session.fetchDates([12, 11])).get(11)).toEqual(receivedAt)
    const [first, second] = await session.fetchHeaders([11, 12])
    expect(parseMailHeader(first!.header)).toEqual({ sender: { name: '陈越', address: 'chen@example.test' }, subject: '客房茶杯采购咨询' })
    expect(second!.parts.map(({ section, kind }) => [section, kind])).toEqual([['2', 'html'], ['1', 'plain']])
    const { bytes, truncated } = (await session.fetchText(11, first!.parts[0]!))!
    expect(decodeMailPart(bytes, first!.parts[0]!)).toBe('请在周五下班前提供报价。')
    expect(truncated).toBe(false)
    const senders = await session.fetchSenders([11, 12])
    expect(senders.map(({ header }) => parseMailHeader(header).sender.address)).toEqual(['chen@example.test', 'mia@mag.test'])
    expect(senders[0]!.receivedAt).toEqual(receivedAt)
    session.close()
    expect(mailbox.forbidden).toEqual([])
    expect(mailbox.commands.map((line) => /^UID \S+|^\S+/.exec(line)![0])).toEqual(['LOGIN', 'ID', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'UID FETCH', 'UID FETCH', 'UID FETCH', 'LOGOUT'])
    expect(mailbox.commands).toContain('UID SEARCH SINCE 25-Dec-2026')
  })

  it('has no command that writes', () => {
    expect(allowedMailCommands.join(' ')).not.toMatch(/SELECT|STORE|APPEND|EXPUNGE|COPY|MOVE|CREATE|DELETE|RENAME/)
  })

  it('accepts extra spaces in SEARCH without accepting malformed UID lists', async () => {
    const mailbox = createMailbox({ answer: (command) => command === 'UID SEARCH' ? [
      '*  SEARCH   11  12  12   0  ',
      '* SEARCH 13  14',
      '* SEARCH 15  -16',
      '* SEARCH 17  12345678901',
      '* SEARCH 18  1e2',
      '* SEARCH 19  BAD',
      '* SEARCH',
      'OK done',
    ].join('\r\n') : undefined })
    const session = await open(mailbox)
    try {
      expect(await session.searchSince(receivedAt)).toEqual([14, 13, 12, 11])
      expect(mailbox.forbidden).toEqual([])
    } finally {
      session.close()
    }
  })

  it('reads the same thing however the bytes are cut', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 40 }), async (chunkSize) => {
      const session = await open(createMailbox({ chunkSize }))
      const [header] = await session.fetchHeaders([11])
      const { bytes } = (await session.fetchText(11, header!.parts[0]!))!
      expect(decodeMailPart(bytes, header!.parts[0]!)).toBe('请在周五下班前提供报价。')
      session.close()
    }), { numRuns: 30 })
  })

  it('takes only the start of a very long text and says so', async () => {
    const session = await open(createMailbox({ mails: [{ ...mails[0]!, text: 'a'.repeat(500_000) }] }))
    const [header] = await session.fetchHeaders([11])
    const { bytes, truncated } = (await session.fetchText(11, header!.parts[0]!))!
    expect(bytes.length).toBe(256 * 1024)
    expect(truncated).toBe(true)
    session.close()
  })

  it('ignores mail it did not ask for', async () => {
    const session = await open(createMailbox({ answer: (command) => command === 'UID FETCH' ? '* 1 FETCH (UID 99 INTERNALDATE "26-Dec-2026 03:20:00 +0000")\r\nOK done' : undefined }))
    expect((await session.fetchDates([11])).size).toBe(0)
    session.close()
  })

  it('distinguishes an absent or invalid body response from a zero byte literal', async () => {
    const mailbox = createMailbox()
    const session = await open(mailbox)
    const [header] = await session.fetchHeaders([11])
    const part = header!.parts[0]!
    for (const reply of [
      'OK done', '* 1 FETCH (UID 11)', '* 1 FETCH (UID 11 BODY[1] NIL)', '* 1 FETCH (UID 11 BODY[1] ())',
      '* 1 FETCH (UID 11 BODY[1]<0> {0}\r\n)', '* 1 FETCH (UID 11 BODY[2] "abc")',
    ]) {
      mailbox.options.answer = () => reply === 'OK done' ? reply : `${reply}\r\nOK done`
      expect(await session.fetchText(11, part), reply).toBeNull()
    }
    mailbox.options.answer = () => '* 1 FETCH (UID 11 BODY[1]<0> {0}\r\n)\r\nOK done'
    expect(await session.fetchText(11, { ...part, size: 0 })).toEqual({ bytes: Buffer.alloc(0), truncated: false })
    session.close()
  })

  it('waits for the requested section even after a status update for the same UID', async () => {
    const mailbox = createMailbox({ chunkSize: 3 })
    const session = await open(mailbox)
    const part = { section: '1.2', size: 4, kind: 'plain' as const, encoding: '8bit', charset: 'utf-8' }
    mailbox.options.answer = () => [
      '* 1 FETCH (UID 11 FLAGS (\\Seen))',
      '* 2 FETCH (UID 12 BODY[1.2]<0> "nope")',
      '* 1 FETCH (UID 12 UID 11 BODY[1.2]<0> "nope")',
      '* 1 FETCH (UID 1.1e1 BODY[1.2]<0> "nope")',
      '* 1 FETCH (UID 11 BODY[1.1]<0> "nope")',
      '* 1 FETCH (UID 11 BODY[1.2]<4> "nope")',
      '* 1 FETCH (UID 11 BODY[1.2]<0> {2}\r\nno)',
      '* 1 FETCH (BODY[1.2]<0> {4}\r\nmail UID 11)',
      'OK done',
    ].join('\r\n')
    expect(await session.fetchText(11, part)).toEqual({ bytes: Buffer.from('mail'), truncated: false })
    expect(mailbox.forbidden).toEqual([])
    session.close()
  })

  it('ignores status-only messages with a date when waiting for a header', async () => {
    const mailbox = createMailbox()
    const session = await open(mailbox)
    mailbox.options.answer = () => [
      '* 1 FETCH (UID 11 FLAGS (\\Seen) INTERNALDATE "26-Dec-2026 03:20:00 +0000")',
      '* 1 FETCH (UID 11 BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "8BIT" 4 1) BODY[HEADER.FIELDS (FROM SUBJECT)]<0> "Subject: Mail")',
      'OK done',
    ].join('\r\n')
    const [header] = await session.fetchHeaders([11])
    expect(header?.header.toString()).toBe('Subject: Mail')
    session.close()
  })

  it('checks the number of encoded bytes up to the requested limit, including quoted responses', async () => {
    const mailbox = createMailbox()
    const session = await open(mailbox)
    const part = { section: '1', size: 4, kind: 'plain' as const, encoding: '8bit', charset: 'utf-8' }
    mailbox.options.answer = () => '* 1 FETCH (UID 11 BODY[1] "mail")\r\nOK done'
    expect(await session.fetchText(11, part)).toEqual({ bytes: Buffer.from('mail'), truncated: false })
    for (const size of [5, 3, 0, 256 * 1024 + 1]) {
      expect(await session.fetchText(11, { ...part, size }), String(size)).toBeNull()
    }
    session.close()
  })

  it('does not mistake an absent header or structure for a mail with no text parts', async () => {
    const mailbox = createMailbox()
    const session = await open(mailbox)
    const image = 'BODYSTRUCTURE ("IMAGE" "PNG" NIL NIL NIL "BASE64" 100)'
    const header = 'BODY[HEADER.FIELDS (FROM SUBJECT)]<0> "Subject: Photo"'
    mailbox.options.answer = () => `* 1 FETCH (UID 11 ${image})\r\n* 2 FETCH (UID 12 ${header})\r\n* 3 FETCH (UID 13 ${image} ${header})\r\nOK done`
    expect((await session.fetchHeaders([11, 12, 13])).map(({ uid, parts }) => [uid, parts])).toEqual([[13, []]])
    session.close()
  })

  it('distinguishes a broken nested body from attachments and keeps a usable alternative at its original section', async () => {
    const mailbox = createMailbox()
    const session = await open(mailbox)
    const image = '("IMAGE" "PNG" NIL NIL NIL "BASE64" 200)'
    const partial = '("TEXT" "PLAIN")'
    const malformed = '("TEXT" "PLAIN" NIL NIL NIL "BASE64" NIL 1)'
    const alternative = '("TEXT" "HTML" NIL NIL NIL "8BIT" 4 1)'
    const structures = [
      `((${partial} "ALTERNATIVE")${image} "MIXED")`,
      `(${malformed}${image} "MIXED")`,
      `(${image} "MIXED")`,
      `((${partial}${alternative} "ALTERNATIVE")${image} "MIXED")`,
    ]
    const lines = structures.map((body, index) => `* ${index + 1} FETCH (UID ${index + 1} BODYSTRUCTURE ${body} BODY[HEADER.FIELDS (FROM SUBJECT)]<0> "Subject: Photos")`)
    mailbox.options.answer = () => [...lines, 'OK done'].join('\r\n')
    const headers = await session.fetchHeaders([1, 2, 3, 4])
    expect(headers.map(({ uid, parts }) => [uid, parts.map(({ section }) => section)])).toEqual([[3, []], [4, ['1.2']]])
    expect(headers[1]).toHaveProperty('incompleteStructure', true)
    session.close()
  })
})

describe('login', () => {
  it('tells a wrong password from a busy server', async () => {
    expect(await failureOf(open(createMailbox(), { credential: 'wrong-code' }))).toBe('credential')
    expect(await failureOf(open(createMailbox({ answer: (command) => command === 'LOGIN' ? 'NO [UNAVAILABLE] too many connections' : undefined })))).toBe('unreachable')
    expect(await failureOf(open(createMailbox({ greeting: '* BYE busy' })))).toBe('unreachable')
  })

  it('tells "the service is off" only when the server says nothing else', async () => {
    const refused = (text: string) => failureOf(open(createMailbox({ answer: (command) => command === 'LOGIN' ? text : undefined })))
    for (const text of ['NO [ALERT] Your account is not enabled for IMAP use.', 'NO IMAP service is not open', 'NO IMAP access is disabled for your domain', "NO User doesn't open IMAP"]) expect(await refused(text), text).toBe('service-off')
    for (const text of ['NO service is not open, password is incorrect, or system is busy', 'NO [AUTHENTICATIONFAILED] Invalid credentials', 'NO [ALERT] Application-specific password required', 'NO account disabled', 'NO']) expect(await refused(text), text).toBe('credential')
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 60 }), async (text) => {
      expect(['credential', 'service-off', 'unreachable']).toContain(await refused(`NO ${text.replace(/[^\x20-\x7e]|[{}]/g, '')}`))
    }), { numRuns: 50 })
  })

  it('tries the next login name only after the first was refused', async () => {
    const mailbox = createMailbox({ loginName: 'lin@icloud.com' })
    const session = await open(mailbox, { loginNames: ['lin', 'lin@icloud.com'] })
    session.close()
    expect(mailbox.commands.filter((line) => line.startsWith('LOGIN')).length).toBe(2)
  })

  it('escapes quotes and never sends a line break', async () => {
    const session = await open(createMailbox({ credential: 'a"b\\cdef' }), { credential: 'a"b\\cdef' })
    session.close()
    const mailbox = createMailbox()
    expect(await failureOf(open(mailbox, { credential: 'abc"\r\nX1 DELETE INBOX' }))).toBe('credential')
    expect(mailbox.commands).toEqual([])
  })

  it('does not carry the words of the server out', async () => {
    const error = await open(createMailbox(), { credential: 'wrong-code' }).catch((reason: unknown) => reason as Error)
    expect(String((error as Error).message)).not.toMatch(/login fail|wrong-code|lin@/)
  })
})

describe('hostile or broken servers', () => {
  function flood(text: string): FakeMailbox {
    return createMailbox({ answer: (command) => command === 'UID SEARCH' ? text : undefined })
  }

  it('drops the connection when a server claims or sends too much', async () => {
    for (const text of ['* X {999999999}\r\nOK', `* SEARCH ${'1 '.repeat(200_000)}\r\nOK done`, `${`* X {500000}\r\n${'a'.repeat(500_000)}\r\n`.repeat(40)}OK done`]) {
      const session = await open(flood(text))
      expect(await failureOf(session.searchSince(new Date()))).toBe('unreachable')
    }
  })

  it('stops when all mailboxes together used up their share', async () => {
    const budget = { remainingBytes: 400 }
    const session = await open(createMailbox({ mails: [{ ...mails[0]!, text: 'a'.repeat(5_000) }] }), { budget })
    const [header] = await session.fetchHeaders([11]).catch(() => [])
    if (header) expect(await failureOf(session.fetchText(11, header.parts[0]!))).toBe('unreachable')
    expect(budget.remainingBytes).toBeLessThan(0)
  })

  it('lists every mail the server names, so that none goes missing without a word', async () => {
    const session = await open(flood(`* SEARCH ${Array.from({ length: 5_000 }, (_value, index) => index + 1).join(' ')}\r\nOK done`))
    expect((await session.searchSince(new Date())).length).toBe(5_000)
    session.close()
  })

  it('gives up on a silent server and on one that hangs up', async () => {
    vi.useFakeTimers()
    const silent = open(createMailbox({ answer: () => 'silent' }))
    const failed = failureOf(silent)
    await vi.advanceTimersByTimeAsync(21_000)
    expect(await failed).toBe('unreachable')
    vi.useRealTimers()
    expect(await failureOf(open(createMailbox({ answer: (command) => command === 'EXAMINE' ? 'close' : undefined })))).toBe('unreachable')
  })

  it('stops at once when the customer disconnects or switches account', async () => {
    const abort = new AbortController()
    const mailbox = createMailbox({ answer: (command) => command === 'UID SEARCH' ? 'silent' : undefined })
    const session = await open(mailbox, { signal: abort.signal })
    const failed = failureOf(session.searchSince(new Date()))
    abort.abort()
    expect(await failed).toBe('unreachable')
    expect(await failureOf(session.searchSince(new Date()))).toBe('unreachable')
    const already = createMailbox()
    expect(await failureOf(open(already, { signal: abort.signal }))).toBe('unreachable')
    expect(already.hosts).toEqual([])
  })

  it('never hangs or crashes on random bytes', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.oneof(fc.constantFrom('* OK\r\n', 'X1 OK\r\n', 'X2 OK\r\n', '* SEARCH 1\r\n', '{5}\r\n', '* OK [UIDVALIDITY 3]\r\n', '(', '\r\n'), fc.string({ maxLength: 10 })), { maxLength: 20 }), async (parts) => {
      const socket = new Duplex({ read() { /* 只推一次。 */ }, write(_chunk, _encoding, done) { done() } })
      setImmediate(() => {
        socket.push(Buffer.from(parts.join(''), 'latin1'))
        socket.push(null)
      })
      const session = await open({ ...createMailbox(), openSocket: () => socket }).catch((error: unknown) => { expect(error).toBeInstanceOf(MailConnectionError); return null })
      if (session) await session.searchSince(new Date()).catch(() => undefined)
      session?.close()
    }), { numRuns: 150 })
  })
})
