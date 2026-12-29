import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import { findMailTextParts, imapText, ImapProtocolError, isImapList, parseImapResponse, type ImapValue, type MailTextPart } from './imap-parse'
import { buildMailTlsOptions } from './providers'

/**
 * 只读收信，自己写而不引第三方库：能发出去的命令只有下面这几条，没有一条会改动邮箱。
 * 打开收件箱用 EXAMINE（只读），取内容用 BODY.PEEK（不会标成已读）。
 */
export const allowedMailCommands = ['LOGIN', 'ID', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'LOGOUT'] as const

/** `service-off`：授权码先不说对不对，这个邮箱没打开收信服务。 */
export type MailConnectionFailure = 'credential' | 'service-off' | 'unreachable'

const failureMessages: Readonly<Record<MailConnectionFailure, string>> = { credential: '授权码不正确或已失效', 'service-off': '邮箱未开启收信服务', unreachable: '暂时无法连接邮箱' }

export class MailConnectionError extends Error {
  readonly failure: MailConnectionFailure

  constructor(failure: MailConnectionFailure, readonly detail?: 'inbox-denied') {
    // 服务器的原话可能带着邮箱地址，不往外带（I13）。
    super(failureMessages[failure])
    this.name = 'MailConnectionError'
    this.failure = failure
  }
}

export interface MailHeader {
  readonly uid: number
  readonly receivedAt: Date | null
  readonly header: Buffer
  /** 标题栏太长，没拿全。 */
  readonly truncated: boolean
  readonly parts: readonly MailTextPart[]
  /** 有一段无法识别或超出尝试次数。备用正文也空时，不能当作整封信都是空的。 */
  readonly incompleteStructure?: boolean
}

export type OpenMailSocket = (host: string) => Duplex

const MAX_LINE_BYTES = 256 * 1024
export const MAX_TEXT_BYTES = 256 * 1024
const MAX_HEADER_BYTES = 16 * 1024
// 服务器不理会要求的长度、一直往外灌时的界线。
const MAX_LITERAL_BYTES = 512 * 1024
const MAX_SESSION_BYTES = 16 * 1024 * 1024
const IDLE_TIMEOUT_MS = 20_000
const FETCH_BATCH = 25

function openTlsSocket(host: string): Duplex {
  return tls.connect(buildMailTlsOptions(host))
}

function quote(value: string): string {
  // 换行会让服务器看到第二条命令。只收可见的英文字符，别的一律不发。
  if (!/^[\x20-\x7e]*$/.test(value)) throw new MailConnectionError('credential')
  return `"${value.replace(/["\\]/g, '\\$&')}"`
}

const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function parseInternalDate(value: string): Date | null {
  const match = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(value)
  if (!match) return null
  const month = monthNames.findIndex((name) => name.toLowerCase() === match[2].toLowerCase())
  if (month < 0 || Number(match[8]) > 23 || Number(match[9]) > 59) return null
  const [day, year, hour, minute, second] = [match[1], match[3], match[4], match[5], match[6]].map(Number)
  // Date.UTC 会把不存在的日期和时间进位，不能凭它把范围外的信列成新信。
  if (hour > 23 || minute > 59 || second > 59) return null
  const local = new Date(Date.UTC(year, month, day, hour, minute, second))
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month || local.getUTCDate() !== day) return null
  const offset = (Number(match[8]) * 60 + Number(match[9])) * (match[7] === '-' ? -1 : 1)
  return new Date(local.getTime() - offset * 60_000)
}

/**
 * 服务器明说是收信服务没打开。同一句里还提到密码的不算：QQ 不管哪样错，回的都是
 * “服务没开、密码不对或者太忙”那一句，单说一样会让客户白忙。
 */
function isServiceOff(refusal: string): boolean {
  return /\b(?:imap|service)\b/i.test(refusal) && /\b(?:not|doesn't|isn't)\s+(?:\w+\s+)?(?:enabled?|open(?:ed)?|activated)\b|\bdisabled\b/i.test(refusal) && !/passw|credential|auth/i.test(refusal)
}

interface Response {
  readonly text: string
  readonly segments: readonly (string | Buffer)[]
}

/** 把收到的字节切成一条条响应。声明的长度不可信，超过上限就当场断开。 */
class ResponseReader {
  private chunks: Buffer = Buffer.alloc(0)
  private received = 0
  private segments: (string | Buffer)[] = []
  private literalBytes: number | null = null

  push(chunk: Buffer): Response[] {
    this.received += chunk.length
    if (this.received > MAX_SESSION_BYTES) throw new ImapProtocolError()
    this.chunks = this.chunks.length === 0 ? chunk : Buffer.concat([this.chunks, chunk])
    const complete: Response[] = []
    for (;;) {
      if (this.literalBytes !== null) {
        if (this.chunks.length < this.literalBytes) return complete
        this.segments.push(Buffer.from(this.chunks.subarray(0, this.literalBytes)))
        this.chunks = this.chunks.subarray(this.literalBytes)
        this.literalBytes = null
      }
      const end = this.chunks.indexOf('\r\n')
      if (end < 0) {
        if (this.chunks.length > MAX_LINE_BYTES) throw new ImapProtocolError()
        return complete
      }
      const line = this.chunks.toString('latin1', 0, end)
      if (line.length > MAX_LINE_BYTES || this.segments.length > 2_000) throw new ImapProtocolError()
      this.chunks = this.chunks.subarray(end + 2)
      const literal = /\{(\d{1,10})\+?\}$/.exec(line)
      if (literal) {
        const size = Number(literal[1])
        if (size > MAX_LITERAL_BYTES) throw new ImapProtocolError()
        this.segments.push(line.slice(0, literal.index))
        this.literalBytes = size
        continue
      }
      this.segments.push(line)
      complete.push({ text: this.segments.filter((segment) => typeof segment === 'string').join(''), segments: this.segments })
      this.segments = []
    }
  }
}

export interface OpenMailSessionOptions {
  readonly host: string
  readonly loginNames: readonly string[]
  readonly credential: string
  readonly needsClientId: boolean
  /** 总时限和“换账号、断开邮箱”都从这里来。 */
  readonly signal: AbortSignal
  /** 几个邮箱一起收时共用的总量，用完就断开。 */
  readonly budget?: { remainingBytes: number }
  readonly openSocket?: OpenMailSocket
}

export interface ReadOnlyMailSession {
  /** 收件箱重建过它就变，跟 UID 合起来才认得准是哪一封。 */
  readonly uidValidity: string
  searchSince(date: Date): Promise<readonly number[]>
  fetchDates(uids: readonly number[]): Promise<ReadonlyMap<number, Date>>
  fetchHeaders(uids: readonly number[]): Promise<readonly MailHeader[]>
  fetchSenders(uids: readonly number[]): Promise<readonly Pick<MailHeader, 'receivedAt' | 'header'>[]>
  /** null 表示没拿到这一段。合法的空正文仍返回零字节。 */
  fetchText(uid: number, part: MailTextPart, limit?: number): Promise<{ readonly bytes: Buffer; readonly truncated: boolean } | null>
  close(): void
}

export async function openMailSession(options: OpenMailSessionOptions): Promise<ReadOnlyMailSession> {
  const { host, loginNames, credential, needsClientId, signal, budget } = options
  if (signal.aborted) throw new MailConnectionError('unreachable')
  const socket = (options.openSocket ?? openTlsSocket)(host)
  const reader = new ResponseReader()
  let sequence = 0
  let closed = false
  let idleTimer: NodeJS.Timeout | undefined
  let waiting: { readonly tag: string | null; readonly untagged: Response[]; readonly resolve: (value: { response: Response; untagged: Response[] }) => void; readonly reject: (error: Error) => void } | null = null

  function close(): void {
    if (closed) return
    closed = true
    clearTimeout(idleTimer)
    signal.removeEventListener('abort', close)
    socket.destroy()
    waiting?.reject(new MailConnectionError('unreachable'))
    waiting = null
  }

  function resetIdleTimer(): void {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(close, IDLE_TIMEOUT_MS)
    idleTimer.unref()
  }

  socket.on('error', close)
  socket.on('close', close)
  socket.on('end', close)
  signal.addEventListener('abort', close, { once: true })
  socket.on('data', (chunk: Buffer) => {
    if (closed) return
    if (budget) budget.remainingBytes -= chunk.length
    if (budget && budget.remainingBytes < 0) {
      close()
      return
    }
    resetIdleTimer()
    let responses: Response[]
    try {
      responses = reader.push(chunk)
    } catch {
      close()
      return
    }
    for (const response of responses) {
      if (!waiting) continue
      if (response.text.startsWith('+')) continue
      if (waiting.tag === null || response.text.startsWith(`${waiting.tag} `)) {
        const { resolve, untagged } = waiting
        waiting = null
        clearTimeout(idleTimer)
        resolve({ response, untagged })
      } else if (response.text.startsWith('* ')) {
        waiting.untagged.push(response)
      }
    }
  })

  function wait(tag: string | null): Promise<{ response: Response; untagged: Response[] }> {
    if (closed) return Promise.reject(new MailConnectionError('unreachable'))
    resetIdleTimer()
    return new Promise((resolve, reject) => { waiting = { tag, untagged: [], resolve, reject } })
  }

  async function run(command: typeof allowedMailCommands[number], parameters: string): Promise<{ ok: boolean; text: string; untagged: Response[] }> {
    sequence += 1
    const tag = `X${sequence}`
    const line = `${tag} ${command}${parameters ? ` ${parameters}` : ''}`
    if (/[\r\n]/.test(line)) throw new ImapProtocolError()
    const answer = wait(tag)
    socket.write(`${line}\r\n`, 'latin1')
    const { response, untagged } = await answer
    const text = response.text.slice(tag.length + 1)
    return { ok: /^OK\b/i.test(text), text, untagged }
  }

  async function runOrFail(command: typeof allowedMailCommands[number], parameters: string): Promise<Response[]> {
    const { ok, untagged } = await run(command, parameters)
    if (!ok) throw new MailConnectionError('unreachable')
    return untagged
  }

  async function login(): Promise<void> {
    for (const [index, name] of loginNames.entries()) {
      const { ok, text } = await run('LOGIN', `${quote(name)} ${quote(credential)}`)
      if (ok) return
      // 服务器忙、连得太多，跟授权码错是两回事：说成授权码错，客户会白白重新生成一个。
      if (!/^NO\b/i.test(text) || /\[(UNAVAILABLE|INUSE|LIMIT|SERVERBUG)\]/i.test(text)) throw new MailConnectionError('unreachable')
      if (index === loginNames.length - 1) throw new MailConnectionError(isServiceOff(text) ? 'service-off' : 'credential')
    }
  }

  function uidSet(uids: readonly number[]): string {
    if (uids.length === 0 || uids.some((uid) => !Number.isSafeInteger(uid) || uid <= 0)) throw new ImapProtocolError()
    return uids.join(',')
  }

  /** 只收问过的那几封，别的当没看见。 */
  async function fetchItems(uids: readonly number[], items: string, part?: MailTextPart, limit = MAX_TEXT_BYTES): Promise<ReadonlyMap<number, ReadonlyMap<string, ImapValue>>> {
    const wanted = new Set(uids)
    const found = new Map<number, ReadonlyMap<string, ImapValue>>()
    const { ok, text, untagged } = await run('UID FETCH', `${uidSet(uids)} (${items})`)
    if (!ok) {
      // 只拒绝了这一段时还能试另一份。断开、协议错误和带状态码的拒绝仍按原来的连接失败处理。
      if (part && /^NO\b(?!\s*\[)/i.test(text)) return found
      throw new MailConnectionError('unreachable')
    }
    for (const { segments } of untagged) {
      if (typeof segments[0] !== 'string' || !/^\* +[1-9]\d* +FETCH\b/i.test(segments[0])) continue
      const values = parseImapResponse(segments)
      const list = values[3]
      if (imapText(values[2]).toUpperCase() !== 'FETCH' || !isImapList(list)) continue
      const fields = new Map<string, ImapValue>()
      for (let index = 0; index + 1 < list.length; index += 2) {
        const name = imapText(list[index]).toUpperCase()
        // 分段取正文时只认请求过的那一段。服务端可省略起点 <0>。
        const key = name.startsWith('BODY[HEADER.FIELDS ') ? 'BODY[HEADER]' : name.replace(/^(BODY\[[\d.]+\])<0>$/, '$1')
        if (fields.has(key)) {
          fields.clear()
          break
        }
        fields.set(key, list[index + 1])
      }
      const rawUid = imapText(fields.get('UID'))
      const uid = Number(rawUid)
      if (!/^[1-9]\d{0,9}$/.test(rawUid) || !wanted.has(uid) || found.has(uid)) continue
      // 同一个 UID 的 FLAGS 通知可能先到。只在这一条响应里找齐请求的段、起点和字节，不拼别的响应。
      if (part) {
        const body = fields.get(`BODY[${part.section}]`)
        if (typeof body !== 'string' && !Buffer.isBuffer(body)) continue
        if (body.length < Math.min(part.size, limit) || body.length > part.size) continue
      } else if (items.includes('BODY.PEEK[HEADER')) {
        if (fields.get('BODY[HEADER]') == null || (items.includes('BODYSTRUCTURE') && !isImapList(fields.get('BODYSTRUCTURE')))) continue
      } else if (fields.get('INTERNALDATE') == null) continue
      found.set(uid, fields)
    }
    return found
  }

  async function fetchBatches<T>(uids: readonly number[], size: number, items: string, read: (uid: number, fields: ReadonlyMap<string, ImapValue>) => T | null): Promise<T[]> {
    const results: T[] = []
    for (let start = 0; start < uids.length; start += size) {
      const batch = uids.slice(start, start + size)
      const found = await fetchItems(batch, items)
      for (const uid of batch) {
        const fields = found.get(uid)
        if (!fields) continue
        const value = read(uid, fields)
        if (value !== null) results.push(value)
      }
    }
    return results
  }

  function toBuffer(value: ImapValue | undefined): Buffer | null {
    return Buffer.isBuffer(value) ? value : typeof value === 'string' ? Buffer.from(value, 'latin1') : null
  }

  try {
    const greeting = await wait(null)
    if (!/^\* OK\b/i.test(greeting.response.text)) throw new MailConnectionError('unreachable')
    await login()
    if (needsClientId) await run('ID', '("name" "Xingmang" "version" "1.0" "vendor" "Xingmang")')
    const { ok, text, untagged } = await run('EXAMINE', 'INBOX')
    // 已登录，不能让定时收信把它当作授权码失效。只有明确拒绝访问时才换连接提示。
    if (/^NO (?:\[NOPERM\](?: |$)|(?:\[ALERT\] )?(?:EXAMINE )?(?:Access denied|Unsafe Login)\b)/i.test(text)) {
      throw new MailConnectionError('unreachable', 'inbox-denied')
    }
    const uidValidity = untagged.map(({ text }) => /\[UIDVALIDITY (\d{1,10})\]/i.exec(text)?.[1]).find((value) => value !== undefined)
    if (!ok || uidValidity === undefined) throw new MailConnectionError('unreachable')

    return {
      uidValidity,
      async searchSince(date) {
        const day = `${date.getUTCDate()}-${monthNames[date.getUTCMonth()]}-${date.getUTCFullYear()}`
        const uids = new Set<number>()
        for (const { text, segments } of await runOrFail('UID SEARCH', `SINCE ${day}`)) {
          const prefix = /^\* +SEARCH +/i.exec(text)
          if (!prefix || segments.length !== 1) continue
          // 有的邮箱用多个空格分隔。先核对整行，避免把损坏的编号拆成几个有效 UID。
          const numbers = text.slice(prefix[0].length).trimEnd().split(/ +/)
          if (!numbers.every((value) => /^\d{1,10}$/.test(value))) continue
          for (const value of numbers) uids.add(Number(value))
        }
        return [...uids].filter((uid) => uid > 0).sort((left, right) => right - left)
      },
      async fetchDates(uids) {
        const dates = await fetchBatches(uids, 200, 'UID INTERNALDATE', (uid, fields) => [uid, parseInternalDate(imapText(fields.get('INTERNALDATE')))] as const)
        return new Map(dates.flatMap(([uid, date]) => date ? [[uid, date] as const] : []))
      },
      fetchHeaders(uids) {
        return fetchBatches(uids, FETCH_BATCH, `UID INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT)]<0.${MAX_HEADER_BYTES}>`, (uid, fields) => {
          const header = toBuffer(fields.get('BODY[HEADER]'))
          const structure = fields.get('BODYSTRUCTURE')
          if (!header || !isImapList(structure)) return null
          let incompleteStructure = false
          const parts = findMailTextParts(structure, () => { incompleteStructure = true })
          if (incompleteStructure && !parts.length) return null
          return { uid, receivedAt: parseInternalDate(imapText(fields.get('INTERNALDATE'))), header, truncated: header.length >= MAX_HEADER_BYTES, parts, ...(incompleteStructure ? { incompleteStructure } : {}) }
        })
      },
      fetchSenders(uids) {
        return fetchBatches(uids, 100, 'UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM)]<0.2048>', (_uid, fields) => ({ receivedAt: parseInternalDate(imapText(fields.get('INTERNALDATE'))), header: toBuffer(fields.get('BODY[HEADER]')) ?? Buffer.alloc(0) }))
      },
      async fetchText(uid, part, limit = MAX_TEXT_BYTES) {
        if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_TEXT_BYTES) throw new ImapProtocolError()
        if (!/^\d{1,3}(\.\d{1,3}){0,40}$/.test(part.section)) throw new ImapProtocolError()
        const fields = await fetchItems([uid], `UID BODY.PEEK[${part.section}]<0.${limit}>`, part, limit)
        const bytes = toBuffer(fields.get(uid)?.get(`BODY[${part.section}]`))
        if (!bytes) return null
        // fetchItems 已核对字节数。刚好取全时仍要严格检查末尾的编码。
        return { bytes: bytes.subarray(0, limit), truncated: part.size > limit }
      },
      close() {
        if (!closed) socket.write('X0 LOGOUT\r\n')
        close()
      },
    }
  } catch (error) {
    close()
    throw error instanceof MailConnectionError ? error : new MailConnectionError('unreachable')
  }
}
