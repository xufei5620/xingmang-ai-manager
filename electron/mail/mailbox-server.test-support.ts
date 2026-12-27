import { Duplex } from 'node:stream'
import { allowedMailCommands } from './imap-session'

/** 本机假邮箱：不开端口，直接接在会话的 socket 上。收到任何会改动邮箱的命令就记下来，由用例判失败。 */
export interface FakeMail {
  readonly uid: number
  readonly receivedAt: Date
  readonly from: string
  readonly subject: string
  readonly text: string
  /** 给了就是网页和纯文字各一份。 */
  readonly html?: string
}

export interface FakeMailboxOptions {
  mails: FakeMail[]
  credential: string
  loginName?: string
  uidValidity?: number
  /** 每次吐几个字节，用来切碎响应。 */
  chunkSize?: number
  /** 返回字符串就用它代替正常的应答（不含标签），`close` 是当场断开，`silent` 是不理。 */
  answer?: (command: string, parameters: string) => string | 'close' | 'silent' | undefined
  greeting?: string
}

export interface FakeMailbox {
  readonly options: FakeMailboxOptions
  readonly commands: string[]
  /** 不该出现的命令。 */
  readonly forbidden: string[]
  readonly hosts: string[]
  openSocket(host: string): Duplex
}

const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function internalDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getUTCDate())}-${monthNames[date.getUTCMonth()]}-${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`
}

export function encodeWord(text: string): string {
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text).toString('base64')}?=`
}

function encodeFrom(from: string): string {
  const match = /^(.*?)\s*<([^<>]*)>$/.exec(from)
  return match ? `${encodeWord(match[1]!)} <${match[2]}>` : from
}

function encodeBody(text: string): string {
  return Buffer.from(text).toString('base64').replace(/(.{76})/g, '$1\r\n')
}

function describePart(subtype: string, encoded: string): string {
  return `("TEXT" "${subtype}" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${encoded.length} ${encoded.split('\r\n').length})`
}

function literal(text: string): string {
  return `{${Buffer.byteLength(text, 'latin1')}}\r\n${text}`
}

export function createFakeMailbox(options: FakeMailboxOptions): FakeMailbox {
  const commands: string[] = []
  const forbidden: string[] = []
  const hosts: string[] = []

  function answerFetch(parameters: string): string {
    const match = /^([\d,]+) \((.*)\)$/.exec(parameters)
    if (!match) return 'BAD syntax'
    const [, uids, items] = match
    const lines: string[] = []
    for (const uid of uids!.split(',').map(Number)) {
      const mail = options.mails.find((candidate) => candidate.uid === uid)
      if (!mail) continue
      const sections = mail.html === undefined ? { 1: encodeBody(mail.text) } : { 1: encodeBody(mail.text), 2: encodeBody(mail.html) }
      const structure = mail.html === undefined ? describePart('PLAIN', sections[1]) : `(${describePart('PLAIN', sections[1])}${describePart('HTML', encodeBody(mail.html))} "ALTERNATIVE" NIL NIL NIL)`
      const fields = [`UID ${uid}`]
      if (items!.includes('INTERNALDATE')) fields.push(`INTERNALDATE "${internalDate(mail.receivedAt)}"`)
      if (items!.includes('BODYSTRUCTURE')) fields.push(`BODYSTRUCTURE ${structure}`)
      const header = /BODY\.PEEK\[HEADER\.FIELDS \(([A-Z ]+)\)\]<0\.(\d+)>/.exec(items!)
      if (header) {
        const text = [header[1]!.includes('FROM') ? `From: ${encodeFrom(mail.from)}` : '', header[1]!.includes('SUBJECT') ? `Subject: ${encodeWord(mail.subject)}` : ''].filter(Boolean).join('\r\n')
        fields.push(`BODY[HEADER.FIELDS (${header[1]})]<0> ${literal(`${text}\r\n\r\n`.slice(0, Number(header[2])))}`)
      }
      const part = /BODY\.PEEK\[(\d+)\]<0\.(\d+)>/.exec(items!)
      if (part) fields.push(`BODY[${part[1]}]<0> ${literal((sections as Record<string, string>)[part[1]!]!.slice(0, Number(part[2])))}`)
      lines.push(`* ${options.mails.indexOf(mail) + 1} FETCH (${fields.join(' ')})`)
    }
    return [...lines, 'OK done'].join('\r\n')
  }

  function answerCommand(command: string, parameters: string): string {
    switch (command) {
      case 'LOGIN': {
        const [name, credential] = [...parameters.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]!.replace(/\\(.)/g, '$1'))
        return credential === options.credential && (options.loginName === undefined || name === options.loginName) ? 'OK welcome' : 'NO [AUTHENTICATIONFAILED] login fail for user'
      }
      case 'ID': return '* ID NIL\r\nOK done'
      case 'EXAMINE': return `* ${options.mails.length} EXISTS\r\n* OK [UIDVALIDITY ${options.uidValidity ?? 7}] ok\r\nOK [READ-ONLY] done`
      case 'UID SEARCH': return `* SEARCH${options.mails.map(({ uid }) => ` ${uid}`).join('')}\r\nOK done`
      case 'UID FETCH': return answerFetch(parameters)
      case 'LOGOUT': return '* BYE\r\nOK done'
      default: return 'BAD unknown'
    }
  }

  return {
    options, commands, forbidden, hosts,
    openSocket(host) {
      hosts.push(host)
      let pending = ''
      const socket = new Duplex({
        read() { /* 有数据时主动推。 */ },
        write(chunk: Buffer, _encoding, done) {
          pending += chunk.toString('latin1')
          for (let end = pending.indexOf('\r\n'); end >= 0; end = pending.indexOf('\r\n')) {
            const line = pending.slice(0, end)
            pending = pending.slice(end + 2)
            const match = /^(\S+) (UID \S+|\S+)(?: (.*))?$/.exec(line)
            const [tag, command, parameters] = [match?.[1] ?? '*', (match?.[2] ?? '').toUpperCase(), match?.[3] ?? '']
            commands.push(`${command} ${parameters}`.trim())
            if (!(allowedMailCommands as readonly string[]).includes(command) || /BODY\[|FLAGS|RFC822/i.test(parameters)) forbidden.push(line)
            const custom = options.answer?.(command, parameters)
            if (custom === 'silent') continue
            if (custom === 'close') {
              socket.destroy()
              break
            }
            const lines = custom ?? answerCommand(command, parameters)
            const last = lines.lastIndexOf('\r\n') + 2
            send(last > 1 ? `${lines.slice(0, last)}${tag} ${lines.slice(last)}\r\n` : `${tag} ${lines}\r\n`)
          }
          done()
        },
      })
      function send(text: string): void {
        const bytes = Buffer.from(text, 'latin1')
        const size = options.chunkSize ?? bytes.length
        for (let start = 0; start < bytes.length; start += size) if (!socket.destroyed) socket.push(bytes.subarray(start, start + size))
      }
      setImmediate(() => { if (!socket.destroyed) send(`${options.greeting ?? '* OK ready'}\r\n`) })
      return socket
    },
  }
}
