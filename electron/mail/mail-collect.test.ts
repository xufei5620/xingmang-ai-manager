import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { collectFrequentSenders, collectMailbox, countSenders, createMailId, createRunBudget, MAX_NEW_MAILS, openMailbox, readSenderCount, resolveMissedSince, resolveWindowStart, screenMail, type MailboxAccess, type ReceivedMail } from './mail-collect'
import { localDay } from './mail-dates'
import type { MailRuleSettings } from './mail-rules'
import { canReuseMail, reviewMail } from './mail-run'
import { createFakeMailbox, type FakeMail, type FakeMailboxOptions } from './mailbox-server.test-support'

const mailbox: MailboxAccess = { mailboxId: 'mailbox-1', providerId: 'qq', address: 'lin@qq.com', credential: 'code-123456' }
const now = new Date('2026-12-26T08:00:00Z')
const since = new Date('2026-12-25T08:00:00Z')
const rules: MailRuleSettings = { filtered: { bank: true, medical: true, payroll: true }, blockedKeywords: ['离婚'], isSenderBlocked: (address) => address === 'blocked@a.test', customRules: 'rules-1' }

function mail(uid: number, minutesAgo: number, text = '请提供报价。', extra: Partial<FakeMail> = {}): FakeMail {
  return { uid, receivedAt: new Date(now.getTime() - minutesAgo * 60_000), from: '陈越 <chen@example.test>', subject: '茶杯', text, ...extra }
}

async function collect(mails: FakeMail[], isKnown: (mailId: string) => boolean = () => false, answer?: FakeMailboxOptions['answer']) {
  const server = createFakeMailbox({ mails, credential: 'code-123456', answer })
  const received: ReceivedMail[] = []
  const result = await collectMailbox({ mailbox, since, isKnown, onMail: (item) => received.push(item), signal: new AbortController().signal, openSocket: server.openSocket, budget: createRunBudget() })
  return { ...result, received, server }
}

describe('collectMailbox', () => {
  it('reads the last 24 hours, newest first, and never touches the mailbox', async () => {
    const { received, skipped, server } = await collect([mail(1, 24 * 60 + 1), mail(2, 24 * 60 - 1), mail(3, 5)])
    expect(received.map(({ mailId }) => mailId)).toEqual([createMailId('mailbox-1', '7', 3), createMailId('mailbox-1', '7', 2)])
    expect(received[0]).toMatchObject({ sender: { name: '陈越', address: 'chen@example.test' }, subject: '茶杯', fullText: '请提供报价。', truncated: false, linkCount: 0 })
    expect(skipped).toBe(0)
    expect(server.forbidden).toEqual([])
    expect(server.hosts).toEqual(['imap.qq.com'])
  })

  it('does not download mail it already has', async () => {
    const known = createMailId('mailbox-1', '7', 3)
    const { received, knownIds, server } = await collect([mail(2, 60), mail(3, 5)], (mailId) => mailId === known)
    expect(knownIds).toEqual([known])
    expect(received).toHaveLength(1)
    expect(server.commands.filter((line) => line.includes('BODY.PEEK') && line.includes(' 3 '))).toEqual([])
  })

  it('hands over the whole subject, however long', async () => {
    const { received } = await collect([mail(1, 5, '请看。', { subject: `${'茶'.repeat(301)}离婚` })])
    expect(received[0]!.subject.endsWith('离婚')).toBe(true)
    expect(screenMail(mailbox, received[0]!, rules, () => false)).toMatchObject({ reason: 'custom' })
    // 长得离谱、标题栏没拿全的，后面有没有就不知道了。
    const long = await collect([mail(1, 5, '请看。', { subject: 'a'.repeat(20_000) })])
    expect(screenMail(mailbox, long.received[0]!, rules, () => false)).toMatchObject({ state: 'waiting', isPartial: true, checkedKeywords: [] })
  })

  it('takes the newest 50 and counts the rest', async () => {
    const { received, skipped } = await collect(Array.from({ length: 60 }, (_value, index) => mail(index + 1, 60 - index)))
    expect(received).toHaveLength(MAX_NEW_MAILS)
    expect(skipped).toBe(10)
    expect(received[0]!.mailId).toBe(createMailId('mailbox-1', '7', 60))
  })

  it('counts what it left also when a day brought thousands', async () => {
    const { received, skipped } = await collect(Array.from({ length: 2_300 }, (_value, index) => mail(index + 1, (2_300 - index) / 2)))
    expect(received).toHaveLength(MAX_NEW_MAILS)
    expect(skipped).toBe(2_300 - MAX_NEW_MAILS)
  })

  it('never lets failed reads crowd out untried messages or counts a mail twice', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 51, max: 100 }), fc.integer({ min: 1, max: 9 }), async (size, step) => {
      const mails = Array.from({ length: size }, (_, i) => mail(i + 1, i))
      const known = new Set<string>()
      const retryQueue = new Set<string>()
      let recovered = false
      const server = createFakeMailbox({
        mails, credential: mailbox.credential,
        answer(command, parameters) {
          if (!recovered && command === 'UID FETCH' && parameters.includes('BODY.PEEK[1]') && Number(parameters.split(' ')[0]) % step === 0) return 'OK done'
        },
      })
      for (let round = 0; round < 5; round += 1) {
        server.commands.length = 0
        recovered = round >= 3
        const result = await collectMailbox({
          mailbox: round === 0 ? mailbox : { ...mailbox, missedSince: since.toISOString() }, retryQueue, since, signal: new AbortController().signal, openSocket: server.openSocket,
          isKnown: (id) => known.has(id), onMail: ({ mailId }) => {
            expect(known.has(mailId)).toBe(false)
            known.add(mailId)
          },
        })
        const requests = server.commands.filter((line) => line.includes('BODYSTRUCTURE')).flatMap((line) => line.split(' ')[2]!.split(','))
        expect(requests.length).toBeLessThanOrEqual(MAX_NEW_MAILS)
        expect(new Set(requests).size).toBe(requests.length)
        expect(known.size + result.skipped).toBe(size)
        if (round === 2) expect(known.size).toBe(size - Math.floor(size / step))
      }
      expect(known.size).toBe(size)
      expect(retryQueue.size).toBe(0)
    }), { numRuns: 10 })
  })

  it('uses the page when the plain text is empty and masks every link', async () => {
    const { received } = await collect([mail(1, 5, '', { subject: '看 https://a.test/x', html: `<p>打开<a href="https://phish.test/login">这里</a>${'。'.repeat(40)}</p><img src="https://track.bad/1.gif">` })])
    expect(received[0]!.subject).toBe('看 [链接：a.test]')
    expect(received[0]!.fullText).toContain('这里[链接：phish.test]')
    expect(received[0]!.linkCount).toBe(2)
  })

  it('uses a readable alternative, but does not mistake missing data for a legitimate empty message', async () => {
    const { received, skipped } = await collect([
      mail(1, 1, '备选正文', { html: '<p>首选正文</p>' }),
      mail(2, 2, '', { html: '<p>没有取到的正文</p>' }),
      mail(3, 3, ''),
      mail(4, 4, '漏掉的正文'),
    ], undefined, (command, parameters) => {
      if (command !== 'UID FETCH') return
      if (parameters.includes('BODY.PEEK[2]')) return 'OK done'
      if (parameters.startsWith('4 (UID BODY.PEEK[1]')) return '* 4 FETCH (UID 4 BODY[1]<0> NIL)\r\nOK done'
    })
    expect(received.map(({ fullText }) => fullText)).toEqual(['备选正文', ''])
    expect(received[1]!.mailId).toBe(createMailId(mailbox.mailboxId, '7', 3))
    expect(skipped).toBe(2)
  })

  it.each(['short', 'corrupt'])('prefers an intact alternative over a %s body and leaves unresolved mail for retry', async (mode) => {
    const text = '完整的邮件正文内容'
    const html = '<p>完整的网页正文内容</p>'
    const result = await collect([mail(1, 1, text, { html }), mail(2, 2, text), mail(3, 3, ''), mail(4, 4, '正常')], undefined, (command, parameters) => {
      if (command !== 'UID FETCH') return
      const match = /^([12]) \(UID BODY\.PEEK\[(\d)\]/.exec(parameters)
      if (!match || match[1] === '1' && match[2] !== '2') return
      const encoded = Buffer.from(match[1] === '1' ? html : text).toString('base64')
      const content = mode === 'short' ? encoded.slice(0, 8) : '!'.repeat(encoded.length)
      return `* ${match[1]} FETCH (UID ${match[1]} BODY[${match[2]}]<0> {${content.length}}\r\n${content})\r\nOK done`
    })
    expect(result.received.map(({ fullText }) => fullText)).toEqual([text, '', '正常'])
    expect(result.skipped).toBe(1)
  })

  it('counts only unknown messages when the date response is incomplete', async () => {
    const known = createMailId(mailbox.mailboxId, '7', 1)
    const result = await collect([mail(1, 1), mail(2, 2), mail(3, 3)], (id) => id === known, (command, parameters) => {
      if (command === 'UID FETCH' && parameters.endsWith('(UID INTERNALDATE)')) return '* 2 FETCH (UID 2 INTERNALDATE NIL)\r\nOK done'
    })
    expect(result).toMatchObject({ received: [], skipped: 2, undated: 2 })
    expect(result.server.commands.some((command) => command.includes('BODY.PEEK'))).toBe(false)
  })

  it('tries the other part after a refusal for one section without swallowing connection failures', async () => {
    const messages = [mail(1, 1, '另一份', { html: '<p>首选</p>' }), mail(2, 2, '单份'), mail(3, 3, '正常')]
    const read = (reply: string) => collect(messages, undefined, (command, parameters) => {
      if (command !== 'UID FETCH') return
      if (parameters.startsWith('1 (UID BODY.PEEK[2]') || parameters.startsWith('2 (UID BODY.PEEK[1]')) return reply
    })
    const partial = await read('NO requested section unavailable')
    expect(partial.received.map(({ fullText }) => fullText)).toEqual(['另一份', '正常'])
    expect(partial.skipped).toBe(1)
    for (const reply of ['close', 'NO [UNAVAILABLE] busy', 'BAD syntax']) await expect(read(reply)).rejects.toMatchObject({ failure: 'unreachable' })
  })

  it('does not count an impossible date rolled forward by the calendar as new mail', async () => {
    const result = await collect([mail(1, 1), mail(2, 2)], undefined, (command, parameters) => {
      if (command !== 'UID FETCH' || !parameters.endsWith('(UID INTERNALDATE)')) return
      return '* 1 FETCH (UID 1 INTERNALDATE "26-Dec-2026 03:00:00 +0000")\r\n* 2 FETCH (UID 2 INTERNALDATE "25-Dec-2026 27:00:00 +0000")\r\nOK done'
    })
    expect(result.received.map(({ mailId }) => mailId)).toEqual([createMailId(mailbox.mailboxId, '7', 1)])
    expect(result).toMatchObject({ skipped: 1, undated: 1 })
  })

  it('keeps what it has when the time is up, and counts the rest', async () => {
    for (const { texts, expected } of [{ texts: 0, expected: null }, { texts: 12, expected: 12 }]) {
      const timeUp = new AbortController()
      let downloaded = 0
      const server = createFakeMailbox({
        mails: Array.from({ length: 60 }, (_value, index) => mail(index + 1, 60 - index)), credential: 'code-123456',
        answer(command, parameters) {
          if (command !== 'UID FETCH' || !parameters.includes('BODY.PEEK[1]')) return undefined
          downloaded += 1
          if (downloaded <= texts) return undefined
          timeUp.abort()
          return 'silent'
        },
      })
      const received: ReceivedMail[] = []
      const work = collectMailbox({ mailbox, since, isKnown: () => false, onMail: (item) => received.push(item), signal: new AbortController().signal, timeUp: timeUp.signal, openSocket: server.openSocket })
      if (expected === null) await expect(work).rejects.toMatchObject({ failure: 'unreachable' })
      else expect(await work).toEqual({ knownIds: [], skipped: 60 - expected })
      expect(received.map(({ mailId }) => mailId)).toEqual(Array.from({ length: texts }, (_value, index) => createMailId('mailbox-1', '7', 60 - index)))
    }
  })

  it('keeps nothing when it was stopped for another reason', async () => {
    const controller = new AbortController()
    const server = createFakeMailbox({
      mails: [mail(1, 9), mail(2, 5)], credential: 'code-123456',
      answer(command, parameters) {
        if (command !== 'UID FETCH' || !parameters.startsWith('1 (') || !parameters.includes('BODY.PEEK[1]')) return undefined
        controller.abort()
        return 'silent'
      },
    })
    await expect(collectMailbox({ mailbox, since, isKnown: () => false, onMail: () => undefined, signal: controller.signal, timeUp: new AbortController().signal, openSocket: server.openSocket })).rejects.toMatchObject({ failure: 'unreachable' })
  })

  it('refuses an address that does not belong to the provider', async () => {
    const server = createFakeMailbox({ mails: [], credential: 'x' })
    expect(() => openMailbox({ ...mailbox, address: 'lin@evil.test' }, { signal: new AbortController().signal, openSocket: server.openSocket })).toThrow()
    expect(server.hosts).toEqual([])
  })
})

describe('collecting alternative mail bodies', () => {
  const limit = 256 * 1024

  function part(kind: string, size: number, encoding = '8BIT') {
    return `("TEXT" "${kind}" ("CHARSET" "UTF-8") NIL NIL "${encoding}" ${size} 1)`
  }

  function collectParts(structure: string, data: Readonly<Record<string, string>>) {
    return collect([mail(1, 1)], undefined, (command, parameters) => {
      if (command !== 'UID FETCH') return
      if (parameters.includes('BODYSTRUCTURE')) return `* 1 FETCH (UID 1 BODYSTRUCTURE ${structure} BODY[HEADER.FIELDS (FROM SUBJECT)]<0> "Subject: Mail")\r\nOK done`
      const section = /BODY\.PEEK\[([\d.]+)\]/.exec(parameters)?.[1]
      if (!section) return
      const bytes = data[section]
      if (bytes === undefined) return 'NO missing section'
      return `* 1 FETCH (UID 1 BODY[${section}]<0> {${bytes.length}}\r\n${bytes})\r\nOK done`
    })
  }

  it('reads a plain body after a security banner, skipping named text and filtering both sections', async () => {
    const banner = 'External mail. Check https://security.test/report?id=1'
    const message = '下周五答复。见 https://desk.test/private 关于离婚的资料。'
    const body = Buffer.from(message).toString('base64')
    const attachment = '("TEXT" "PLAIN" ("NAME" "notes.txt") NIL NIL "8BIT" 3 1)'
    const structure = `(${part('PLAIN', banner.length)}${attachment}${part('PLAIN', body.length, 'BASE64')} "MIXED")`
    const { received, server, skipped } = await collectParts(structure, { 1: banner, 2: 'bad', 3: body })
    expect(received).toMatchObject([{
      fullText: 'External mail. Check [链接：security.test]\n\n下周五答复。见 [链接：desk.test] 关于离婚的资料。',
      linkCount: 2, truncated: false,
    }])
    expect(screenMail(mailbox, received[0]!, rules, () => false)).toMatchObject({ reason: 'custom' })
    expect(skipped).toBe(0)
    expect(server.commands.some((line) => line.includes('BODY.PEEK[2]'))).toBe(false)
    expect(server.forbidden).toEqual([])
  })

  it('uses the HTML alternative when a short placeholder is long on the wire', async () => {
    const text = '请使用支持网页格式的邮件客户端来阅读这封邮件。'
    expect(Buffer.from(text).toString('base64').length).toBeGreaterThan(80)
    const { received } = await collect([mail(1, 1, text, { html: '<p>请在周五下班前提供报价。</p>' })])
    expect(received).toMatchObject([{ fullText: '请在周五下班前提供报价。', truncated: false }])
  })

  it('recognizes a long HTML placeholder and retains the plain version if the page is unreadable', async () => {
    const text = 'This message is only available in HTML. Please use a mail client that supports HTML to view it.'
    const { received } = await collect([
      mail(1, 1, text, { html: '<p>Meet at 10.</p>' }),
      mail(2, 2, text, { html: '<p>Missing</p>' }),
    ], undefined, (command, parameters) => {
      if (command === 'UID FETCH' && parameters.startsWith('2 (UID BODY.PEEK[2]')) return 'NO missing section'
    })
    expect(received.map(({ fullText }) => fullText)).toEqual(['Meet at 10.', text])
  })

  const notice = '明天上午十点在三号会议室开会，请带上季度报表。'
  it.each([
    ['the plain text', notice, '<p>查看通知</p>', notice],
    ['the page', '查看通知', `<p>${notice}</p>`, notice],
    ['the plain text when both mention a page', `${notice}网页版见链接。`, '<p>点击查看通知</p>', `${notice}网页版见链接。`],
    ['the page when the plain text only points to it', '本邮件为网页格式，请点击查看。', '<p>点击领取，编号 1234</p>', '点击领取，编号 1234'],
    ['the page when both say something', '备选正文写在这里', '<p>首选正文写在这里</p>', '首选正文写在这里'],
  ])('keeps %s, whichever version holds the content, and only once', async (_name, text, html, expected) => {
    const { received } = await collect([mail(1, 1, text, { html })])
    expect(received).toMatchObject([{ fullText: expected, truncated: false }])
  })

  it.each([
    ['下载工资条请用网页版查看', '<p>会议改到周五下午三点，地点不变。</p>'],
    ['会议改到周五下午三点，地点不变。', '<p>查看工资条</p>'],
  ])('keeps the whole mail back when the version not used says something filtered: %s', async (text, html) => {
    const { received } = await collect([mail(1, 1, text, { html })])
    expect(received[0]).toMatchObject({ fullText: '会议改到周五下午三点，地点不变。' })
    expect(screenMail(mailbox, received[0]!, { ...rules, blockedKeywords: ['工资条'] }, () => false)).toMatchObject({ reason: expect.any(String) })
  })

  it('shares one reading limit between both versions and says when it was not enough', async () => {
    const plain = `${' '.repeat(limit - 1_000)}Open the HTML page`
    const html = `<p>${'a'.repeat(4_000)}</p>`
    const structure = `(${part('PLAIN', Buffer.byteLength(plain))}${part('HTML', html.length)} "ALTERNATIVE")`
    const { received, server } = await collect([mail(1, 1)], undefined, (command, parameters) => {
      if (command !== 'UID FETCH') return
      if (parameters.includes('BODYSTRUCTURE')) return `* 1 FETCH (UID 1 BODYSTRUCTURE ${structure} BODY[HEADER.FIELDS (FROM SUBJECT)]<0> "Subject: Mail")\r\nOK done`
      const match = /BODY\.PEEK\[(\d)\]<0\.(\d+)>/.exec(parameters)
      if (!match) return
      const bytes = Buffer.from(match[1] === '1' ? plain : html).subarray(0, Number(match[2]))
      return `* 1 FETCH (UID 1 BODY[${match[1]}]<0> {${bytes.length}}\r\n${bytes.toString()})\r\nOK done`
    })
    const asked = server.commands.flatMap((line) => /BODY\.PEEK\[\d\]<0\.(\d+)>/.exec(line)?.[1] ?? []).map(Number)
    expect(asked).toHaveLength(2)
    expect(asked[1]).toBeLessThanOrEqual(limit - Buffer.byteLength(plain))
    expect(received).toMatchObject([{ truncated: true }])
  })

  it('leaves room for one nested alternative next to a banner and never appends both views', async () => {
    const banner = 'External'
    const plain = 'Please read this message in a mail client that supports HTML display.'.repeat(2)
    const html = '<p>Meet in room 304</p>'
    const structure = `(${part('PLAIN', banner.length)}(${part('PLAIN', plain.length)}${part('HTML', html.length)} "ALTERNATIVE") "MIXED")`
    const { received, server } = await collectParts(structure, { 1: banner, '2.1': plain, '2.2': html })
    expect(received).toMatchObject([{ fullText: 'External\n\nMeet in room 304', truncated: false }])
    expect(server.commands.filter((line) => /BODY\.PEEK\[\d/.test(line))).toHaveLength(2)
  })

  it('keeps one copy of repeated content and counts its links once', async () => {
    const body = 'Agenda https://desk.test/private'
    const plain = part('PLAIN', body.length)
    const { received } = await collectParts(`(${plain}${plain} "MIXED")`, { 1: body, 2: body })
    expect(received).toMatchObject([{ fullText: 'Agenda [链接：desk.test]', linkCount: 1, truncated: false }])
  })

  it('shares the body limit between independent sections even if the server sends more', async () => {
    const first = 'Banner'.padEnd(limit - 4)
    const rest = 'MailExtra'
    const { received, server } = await collectParts(`(${part('PLAIN', first.length)}${part('PLAIN', rest.length)} "MIXED")`, { 1: first, 2: rest })
    expect(server.commands).toContain('UID FETCH 1 (UID BODY.PEEK[2]<0.4>)')
    expect(received).toMatchObject([{ fullText: 'Banner\n\nMail', truncated: true }])
  })

  it('does not spend both reads on banners before the actual body', async () => {
    const short = part('PLAIN', 4)
    const third = 'Please confirm the quote by Friday.'
    const { received, server } = await collectParts(`(${short}${short}${part('PLAIN', third.length)} "MIXED")`, { 1: 'Note', 2: 'Info', 3: third })
    expect(received).toMatchObject([{ fullText: `Note\n\n${third}`, truncated: true }])
    expect(server.commands.filter((line) => /BODY\.PEEK\[\d/.test(line))).toHaveLength(2)
  })

  it('does not claim to have checked a missing section or a third independent body', async () => {
    const plain = part('PLAIN', 4)
    for (const count of [2, 3]) {
      const { received, server } = await collectParts(`(${plain.repeat(count)} "MIXED")`, count === 2 ? { 1: 'Part' } : { 1: 'Part', 2: 'More', 3: 'Last' })
      expect(received).toMatchObject([{ truncated: true }])
      expect(screenMail(mailbox, received[0]!, rules, () => false)).toMatchObject({ isPartial: true, checkedKeywords: [] })
      expect(server.commands.filter((line) => /BODY\.PEEK\[\d/.test(line))).toHaveLength(2)
    }
  })

  it('collects an unencoded section with a NIL transfer encoding', async () => {
    const { received, skipped } = await collectParts(part('PLAIN', 4).replace('"8BIT"', 'NIL'), { 1: 'Mail' })
    expect(received).toMatchObject([{ fullText: 'Mail', truncated: false }])
    expect(skipped).toBe(0)
  })

  describe.each(['PLAIN', 'HTML'])('second %s part', (kind) => {
    const alternative = kind === 'HTML' ? '<p>Agenda</p>' : 'Agenda'
    const attachment = '("TEXT" "PLAIN" ("NAME" "notes.txt") NIL NIL "8BIT" 3 1)'
    it.each([
      ['empty', '', 0, '8BIT'],
      ['blank', '  ', 2, '8BIT'],
      ['damaged', '!!!!', 4, 'BASE64'],
      ['short', 'ab', 4, '8BIT'],
    ] as const)('skips attachments and uses the original section when the first is %s', async (_reason, bytes, size, encoding) => {
      const structure = `(${part(kind, size, encoding)}${attachment}(${part(kind, alternative.length)} "ALTERNATIVE") "MIXED")`
      const { received, skipped, server } = await collectParts(structure, { 1: bytes, 2: 'bad', '3.1': alternative })
      expect(received.map(({ fullText }) => fullText)).toEqual(['Agenda'])
      expect(skipped).toBe(0)
      expect(server.commands.filter((line) => /BODY\.PEEK\[\d/.test(line))).toEqual([
        'UID FETCH 1 (UID BODY.PEEK[1]<0.262144>)', 'UID FETCH 1 (UID BODY.PEEK[3.1]<0.262144>)',
      ])
      expect(server.forbidden).toEqual([])
    })
  })

  it('does not infer an empty message from two blank parts while another is unchecked', async () => {
    const plain = part('PLAIN', 4)
    const { received, skipped, server } = await collectParts(`(${plain.repeat(3)} "ALTERNATIVE")`, { 1: '    ', 2: '    ', 3: 'more' })
    expect(received).toEqual([])
    expect(skipped).toBe(1)
    expect(server.commands.filter((line) => /BODY\.PEEK\[\d/.test(line))).toHaveLength(2)
  })

  it('accepts an empty first part only after a second part is also confirmed empty', async () => {
    const pair = `(${part('PLAIN', 0)}${part('PLAIN', 4)} "ALTERNATIVE")`
    const absent = await collectParts(pair, { 1: '' })
    expect(absent).toMatchObject({ received: [], skipped: 1 })
    const blank = await collectParts(pair, { 1: '', 2: '    ' })
    expect(blank).toMatchObject({ received: [{ fullText: '', truncated: false }], skipped: 0 })
  })

  it('does not flag a complete body at the byte limit as partial', async () => {
    const valid = 'Mail'.padStart(limit)
    const complete = await collectParts(part('PLAIN', limit), { 1: valid })
    expect(complete.received).toMatchObject([{ fullText: 'Mail', truncated: false }])
  })

  it('only tolerates an unfinished escape at the byte limit when more bytes were declared', async () => {
    const cut = 'Mail=E'.padStart(limit)
    const damaged = await collectParts(part('PLAIN', limit, 'QUOTED-PRINTABLE'), { 1: cut })
    expect(damaged).toMatchObject({ received: [], skipped: 1 })
    const partial = await collectParts(part('PLAIN', limit + 1, 'QUOTED-PRINTABLE'), { 1: cut })
    expect(partial.received).toMatchObject([{ fullText: 'Mail', truncated: true }])
  })

  it('does not infer a completely blank message from a capped prefix', async () => {
    const blank = await collectParts(part('PLAIN', limit + 1), { 1: ' '.repeat(limit) })
    expect(blank).toMatchObject({ received: [], skipped: 1 })
  })
})

describe('resolveWindowStart', () => {
  it.each([28, 37, 40, 50])('continues at the previous collection across a %i-hour local day', (hours) => {
    const previous = new Date(now.getTime() - hours * 3_600_000)
    const mailbox = { receivedUntil: previous.toISOString() }
    expect(resolveWindowStart(now, mailbox)).toEqual(previous)
    expect(resolveMissedSince(now, mailbox)).toBe(mailbox.receivedUntil)
  })

  it('closes a small gap but does not go back days', () => {
    const startAfter = (receivedUntil: string | null) => resolveWindowStart(now, { receivedUntil })
    expect(startAfter(null)).toEqual(since)
    expect(startAfter('2026-12-25T07:50:00Z')).toEqual(new Date('2026-12-25T07:50:00Z'))
    expect(startAfter('2026-12-20T07:50:00Z')).toEqual(since)
    expect(startAfter('2026-12-26T07:50:00Z')).toEqual(since)
  })

  it('goes back to where a mailbox that was down had stopped, as far as the reports are kept', () => {
    const received = '2026-12-24T08:00:00.000Z'
    // 早上收过、下午没连上：收过的那段不算漏掉的。
    expect(resolveMissedSince(now, { receivedUntil: '2026-12-26T07:00:00.000Z' })).toBe('2026-12-26T07:00:00.000Z')
    expect(resolveMissedSince(now, { receivedUntil: null })).toBe('2026-12-25T08:00:00.000Z')
    expect(resolveMissedSince(now, { receivedUntil: '2026-12-25T07:50:00.000Z' })).toBe('2026-12-25T07:50:00.000Z')
    // 软件停了很多天的照旧不补。
    expect(resolveMissedSince(now, { receivedUntil: '2026-12-01T08:00:00.000Z' })).toBe('2026-12-25T08:00:00.000Z')
    expect(resolveMissedSince(now, { receivedUntil: received, missedSince: received })).toBe(received)
    expect(resolveWindowStart(now, { receivedUntil: received, missedSince: received })).toEqual(new Date(received))
    expect(resolveWindowStart(now, { receivedUntil: null, missedSince: '2026-12-26T07:00:00.000Z' })).toEqual(since)
    expect(resolveWindowStart(now, { receivedUntil: null, missedSince: '2026-12-01T07:00:00.000Z' })).toEqual(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6))
  })
})

describe('screenMail', () => {
  const received: ReceivedMail = { mailId: 'a'.repeat(32), sender: { name: '陈越', address: 'chen@example.test' }, receivedAt: now, subject: '茶杯', fullText: '请提供报价。', truncated: false, linkCount: 0 }
  const screen = (change: Partial<ReceivedMail>) => screenMail(mailbox, { ...received, ...change }, rules, (address) => address === 'boss@a.test')

  it('checks the whole text before cutting it', () => {
    const padding = '正文。'.repeat(2_000)
    expect(screen({ fullText: `${padding}本期账单已出` })).toEqual({ mailId: received.mailId, mailboxId: 'mailbox-1', reason: 'bank' })
    expect(screen({ fullText: `${padding}离婚` })).toMatchObject({ reason: 'custom' })
    const kept = screen({ fullText: padding })
    expect(kept).toMatchObject({ state: 'waiting', truncated: true })
    expect('text' in kept && kept.text.length).toBeLessThanOrEqual(4_000)
  })

  it('checks the whole subject before cutting it', () => {
    const padding = '茶'.repeat(301)
    expect(screen({ subject: `${padding}离婚` })).toMatchObject({ reason: 'custom' })
    expect(screen({ subject: `${padding}本期账单已出` })).toMatchObject({ reason: 'bank' })
    const kept = screen({ subject: `${padding}最后` })
    expect(kept).toMatchObject({ state: 'waiting', truncated: true })
    expect('subject' in kept && kept.subject).toBe('茶'.repeat(300))
  })

  it('does not vouch for a part that was never downloaded', () => {
    const kept = screen({ truncated: true })
    expect(kept).toMatchObject({ truncated: true, isPartial: true, checkedKeywords: [] })
    expect('state' in kept && [reviewMail(kept, rules), canReuseMail(kept, rules), reviewMail(kept, { ...rules, blockedKeywords: [] })]).toEqual(['unverifiable', true, 'allowed'])
  })

  it('keeps nothing but the reason of a blocked mail', () => {
    expect(Object.keys(screen({ subject: '您的验证码', fullText: '839201' }))).toEqual(['mailId', 'mailboxId', 'reason'])
    expect(screen({ sender: { name: 'x', address: 'blocked@a.test' } })).toMatchObject({ reason: 'custom' })
  })

  it('marks foreign mail, important people and fake official senders', () => {
    expect(screen({ subject: 'Photos', fullText: 'Could you please let us know by January 5 whether we may print them?' })).toMatchObject({ foreignLanguage: '英文' })
    expect(screen({ sender: { name: '老板', address: 'boss@a.test' } })).toMatchObject({ important: true })
    expect(screen({ sender: { name: 'QQ邮箱安全中心', address: 'a@b.test' } })).toMatchObject({ impersonation: expect.stringContaining('QQ 邮箱') as string })
  })
})

describe('countSenders', () => {
  const day = localDay(now)
  const chen = { address: 'chen@example.test', name: '陈越' }
  const from = (daysAgo: number, address = chen.address) => ({ address, name: '新名字', receivedAt: new Date(now.getTime() - daysAgo * 86_400_000) })

  it('keeps thirty days and nothing older', () => {
    expect(countSenders([{ ...chen, days: [[day - 1, 2], [day - 29, 3], [day - 30, 40]] }], [from(0), from(1)], now)).toEqual([{ ...chen, days: [[day - 1, 3], [day - 29, 3], [day, 1]] }])
    expect(countSenders([{ ...chen, days: [[day - 30, 40]] }], [from(31, 'old@a.test')], now)).toEqual([])
    expect(readSenderCount({ ...chen, days: [[day, 1], [day - 29, 3], [day - 30, 40]] }, now)).toBe(4)
  })

  it('puts who writes most first and leaves out who has no address', () => {
    const counted = countSenders([], [from(0, 'a@a.test'), from(1, 'b@a.test'), from(2, 'b@a.test'), from(0, '')], now)
    expect(counted.map(({ address }) => address)).toEqual(['b@a.test', 'a@a.test'])
  })
})

describe('collectFrequentSenders', () => {
  it('counts who writes most, day by day', async () => {
    const server = createFakeMailbox({ credential: 'code-123456', mails: [mail(1, 24 * 60 + 5), mail(2, 5), mail(3, 5, 'x', { from: 'Mia <mia@mag.test>' })] })
    const today = localDay(mail(2, 5).receivedAt)
    const session = await openMailbox(mailbox, { signal: new AbortController().signal, openSocket: server.openSocket })
    expect(await collectFrequentSenders(session, now)).toEqual([{ address: 'chen@example.test', name: '陈越', days: [[today, 1], [today - 1, 1]] }, { address: 'mia@mag.test', name: 'Mia', days: [[today, 1]] }])
    session.close()
    expect(server.commands.some((line) => /SUBJECT|BODY\.PEEK\[\d/.test(line))).toBe(false)
  })
})
