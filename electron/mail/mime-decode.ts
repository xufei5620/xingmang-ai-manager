import type { MailTextPart } from './imap-parse'

// 和 imap-session 的两次分段请求一致。服务器可能没有按要求截断，先限字节再展开编码词。
const MAX_HEADER_BYTES = 16 * 1024
const MAX_TEXT_BYTES = 256 * 1024

/** 邮件里写的字符集名字五花八门，这几个要换成解码器认得的。GB18030 包着 GBK 和 GB2312，一律用它。 */
const charsetAliases: Readonly<Record<string, string | null>> = {
  gb2312: 'gb18030', gbk: 'gb18030', 'x-gbk': 'gb18030', cp936: 'gb18030', ms936: 'gb18030', gb_1980: 'gb18030', 'gb_2312-80': 'gb18030', 'euc-cn': 'gb18030',
  utf8: 'utf-8', 'big5-hkscs': 'big5', cp950: 'big5', cp1252: 'windows-1252',
  // 写了等于没写，按没写的办法猜。
  'us-ascii': null, ascii: null, 'unknown-8bit': null, 'x-unknown': null, default: null, binary: null,
}

type DecodeMode = 'lenient' | 'complete' | 'truncated'

export function decodeCharset(bytes: Uint8Array, charset: string | null, mode: DecodeMode = 'lenient'): string {
  // 编码词里可能写成 utf-8*en，星号后面是语种。
  const name = (charset ?? '').trim().replace(/^["']|["']$/g, '').split('*')[0].toLowerCase()
  const label = Object.hasOwn(charsetAliases, name) ? charsetAliases[name] : name
  const fatal = mode !== 'lenient'
  let decoder: TextDecoder | undefined
  if (label) {
    try {
      decoder = new TextDecoder(label, { fatal })
    } catch {
      // 不认识的字符集，当成没写。
    }
  }
  if (!decoder) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: mode !== 'complete' })
    } catch {
      decoder = new TextDecoder('gb18030', { fatal })
    }
  }
  // 只有主动截断才允许尾字不完整。已知字符集解码失败时不能再猜一种把坏字节变成可读的字。
  return decoder.decode(bytes, { stream: mode === 'truncated' })
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

/** 标题里不合规矩的 = 原样留着。收正文时要能分清坏数据和合法的空信。 */
function decodeQuotedPrintable(bytes: Uint8Array, mode: DecodeMode = 'lenient'): Buffer {
  const output = Buffer.allocUnsafe(bytes.length)
  let length = 0
  let index = 0
  while (index < bytes.length) {
    if (bytes[index] !== 61) {
      output[length++] = bytes[index++]
      continue
    }
    // 行尾的 = 是“这一行没完”，后面可能还跟着空格。
    let next = index + 1
    while (next < bytes.length && (bytes[next] === 32 || bytes[next] === 9)) next += 1
    if (next >= bytes.length) {
      if (mode === 'complete') throw new Error('邮件正文编码不完整')
      break
    }
    if (bytes[next] === 10 || (bytes[next] === 13 && bytes[next + 1] === 10)) {
      index = next + (bytes[next] === 13 ? 2 : 1)
      continue
    }
    const high = hexValue(bytes[index + 1])
    const low = index + 2 < bytes.length ? hexValue(bytes[index + 2]) : -1
    if (high >= 0 && low >= 0) {
      output[length++] = high * 16 + low
      index += 3
    } else {
      if (mode === 'truncated' && next === bytes.length - 1 && (high >= 0 || bytes[next] === 13)) break
      if (mode !== 'lenient') throw new Error('邮件正文编码无效')
      output[length++] = bytes[index++]
    }
  }
  return output.subarray(0, length)
}

export function decodeTransferEncoding(bytes: Buffer, encoding: string, mode: DecodeMode = 'lenient'): Buffer {
  switch (encoding.trim().toLowerCase()) {
    case 'base64': {
      const encoded = bytes.toString('latin1').replace(/[ \t\r\n]/g, '')
      // Buffer.from 会静默跳过坏字节。主动截断时末组可能没收全，前面的字符仍要逐一合法。
      if (mode !== 'lenient' && !/^[a-zA-Z0-9+/]*={0,2}$/.test(encoded)) throw new Error('邮件正文编码无效')
      const decoded = Buffer.from(encoded, 'base64')
      if (mode === 'complete' && decoded.toString('base64') !== encoded) throw new Error('邮件正文编码不完整')
      return decoded
    }
    case 'quoted-printable':
      return decodeQuotedPrintable(bytes, mode)
    case '7bit':
    case '8bit':
    case 'binary':
      return bytes
    default:
      if (mode !== 'lenient') throw new Error('邮件正文编码无法识别')
      return bytes
  }
}

export function decodeMailPart(bytes: Buffer, part: Pick<MailTextPart, 'charset' | 'encoding'>, mode: DecodeMode = 'lenient'): string {
  return decodeCharset(decodeTransferEncoding(bytes.subarray(0, MAX_TEXT_BYTES), part.encoding, mode), part.charset, mode)
}

/** 解不出正文就试另一份，不能拿坏数据过滤关键词或交给 AI。空字符串仍是成功。 */
export function tryDecodeMailPart(bytes: Buffer, part: Pick<MailTextPart, 'charset' | 'encoding'>, truncated: boolean): string | null {
  const mode = truncated || bytes.length > MAX_TEXT_BYTES ? 'truncated' : 'complete'
  try {
    const text = decodeMailPart(bytes, part, mode)
    return text.includes('\ufffd') && !/[^\s\ufffd]/.test(text) ? null : text
  } catch {
    return null
  }
}

const encodedWord = /=\?([^?\s]{1,60})\?([bBqQ])\?([^?]*)\?=/g

function decodeWord(encoding: string, text: string): Buffer {
  return encoding.toLowerCase() === 'b'
    ? Buffer.from(text, 'base64')
    : decodeQuotedPrintable(Buffer.from(text.replaceAll('_', ' '), 'latin1'))
}

/**
 * 标题和名字。`raw` 是按 latin1 读进来的原始字节。一个汉字可能被切在两个相邻的编码词里，
 * 字符集一样的要先把字节拼起来再解；两个编码词中间的空白是折行用的，不算内容。
 */
export function decodeHeaderText(raw: string): string {
  const pieces: string[] = []
  let pending = null as { readonly charset: string; readonly bytes: Buffer[] } | null
  let end = 0

  function flush(): void {
    if (pending) pieces.push(decodeCharset(Buffer.concat(pending.bytes), pending.charset))
    pending = null
  }

  for (const match of raw.matchAll(encodedWord)) {
    const between = raw.slice(end, match.index)
    const charset = match[1].toLowerCase()
    if (between.trim() !== '' || !pending) {
      flush()
      if (between) pieces.push(decodeCharset(Buffer.from(between, 'latin1'), null))
    }
    const bytes = decodeWord(match[2], match[3])
    if (pending?.charset === charset) pending.bytes.push(bytes)
    else {
      flush()
      pending = { charset, bytes: [bytes] }
    }
    end = match.index + match[0].length
  }
  flush()
  if (end < raw.length) pieces.push(decodeCharset(Buffer.from(raw.slice(end), 'latin1'), null))
  return pieces.join('')
}

// 控制字符、零宽字符、左右翻转符：看不见，却能让名字看起来像另一个人、让关键词对不上。
const invisibleCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\uddef]/g

export function removeInvisibleCharacters(text: string): string {
  return text.replace(invisibleCharacters, '')
}

function cleanLine(text: string, maximum = Number.POSITIVE_INFINITY): string {
  return trimToLength(removeInvisibleCharacters(text).replace(/\s+/g, ' ').trim(), maximum)
}

/** 不把一个表情切成两半。 */
export function trimToLength(text: string, maximum: number): string {
  if (text.length <= maximum) return text
  const last = text.charCodeAt(maximum - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maximum - 1 : maximum)
}

export interface MailSender {
  readonly name: string
  readonly address: string
}

/** 只取第一个人。名字里的逗号、尖括号会带引号，按引号和括号一个字一个字看。 */
export function parseMailSender(raw: string): MailSender {
  let name = ''
  let address = ''
  let comment = ''
  let place: 'name' | 'quoted' | 'address' | 'comment' = 'name'
  scan: for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index]
    switch (place) {
      case 'quoted':
        if (character === '\\') {
          index += 1
          name += raw[index] ?? ''
        } else if (character === '"') place = 'name'
        else name += character
        break
      case 'address':
        if (character === '>') break scan
        address += character
        break
      case 'comment':
        if (character === ')') place = 'name'
        else comment += character
        break
      default:
        if (character === '"') place = 'quoted'
        else if (character === '<') place = 'address'
        else if (character === '(') place = 'comment'
        else if (character === ',' || character === ';') break scan
        else name += character
    }
  }
  if (!address && name.includes('@')) {
    address = name
    name = comment
  }
  const cleanAddress = cleanLine(address, 254).toLowerCase()
  const cleanName = cleanLine(decodeHeaderText(name), 100)
  return { address: cleanAddress, name: cleanName || trimToLength(cleanAddress, 100) || '未知发件人' }
}

/** 只取标题栏里的两项。保留接收范围内的整个标题，过滤客户关键词后才按显示长度裁。 */
export function parseMailHeader(header: Buffer): { readonly sender: MailSender; readonly subject: string } {
  const fields = new Map<string, string>()
  const [block] = header.toString('latin1', 0, MAX_HEADER_BYTES).split(/\r?\n\r?\n/, 1)
  const lines = block.replace(/\r?\n(?=[ \t])/g, '').split(/\r?\n/)
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    if ((name === 'from' || name === 'subject') && !fields.has(name)) fields.set(name, line.slice(colon + 1).trim())
    if (fields.size === 2) break
  }
  return {
    sender: parseMailSender(fields.get('from') ?? ''),
    subject: cleanLine(decodeHeaderText(fields.get('subject') ?? '')) || '无标题',
  }
}
