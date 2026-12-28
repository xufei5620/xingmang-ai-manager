import { maskEmailAddresses, redactSecretPatterns, SECRET_FIELD_NAME } from './redaction-patterns'

// 公用那张表（redaction-patterns.ts）认的是照原样打印的密钥。这里补外面又包了一层的：转义过的 JSON、
// 编码过的内容。没有直接加进那张表：它还被拿来判断“这个名字、这条命令里有没有密钥”，要认得快、认得窄。

const redacted = '[REDACTED]'

// 引号的几种包法：前面带反斜杠（几层都算）、写成 \u0022、写成网页里的 &quot;。
const wrappedQuote = '\\\\+["\']|\\\\*u00(?:22|27)|&quot;|&#(?:34|39);'
const wrappedSecretField = new RegExp(`${SECRET_FIELD_NAME}(${wrappedQuote})\\s*[:=：]\\s*\\1`, 'gi')

/** 值读到同一层的引号为止，中间换了行也算；更深一层的引号前面多一个反斜杠，不算。没有就返回 -1。 */
function closingQuoteAt(value: string, quote: string, from: number): number {
  let at = value.indexOf(quote, from)
  while (at > 0 && value[at - 1] === '\\') at = value.indexOf(quote, at + 1)
  return at
}

function redactEscapedFields(value: string): string {
  const unclosed = new Set<string>()
  let result = ''
  let copied = 0
  wrappedSecretField.lastIndex = 0
  for (let field = wrappedSecretField.exec(value); field; field = wrappedSecretField.exec(value)) {
    const start = wrappedSecretField.lastIndex
    const quote = field[1]
    // 从前面找不到的，从后面也找不到：记下来，免得每一处都读到头。
    let end = unclosed.has(quote) ? -1 : closingQuoteAt(value, quote, start)
    if (end < 0) {
      // 没有收尾的（被截断的）只读到换行：再往后是别的话，一起遮掉就看不出后面写了什么。
      unclosed.add(quote)
      const rest = value.slice(start).search(/[\r\n]/)
      end = rest < 0 ? value.length : start + rest
    }
    result += `${value.slice(copied, start)}${redacted}`
    copied = end
    wrappedSecretField.lastIndex = end
  }
  return copied === 0 ? value : result + value.slice(copied)
}

// 转义过的一个字：JSON 和各种语言里的反斜杠写法、网页里的写法。
const escapedCharacter = /\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\\/"'`nrtbfv]))|&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|(amp|quot|apos|lt|gt));/g
const plainEscapes: Readonly<Record<string, string>> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }

function toCharacter(code: number, original: string): string {
  if (code > 0x10ffff) return original
  const character = String.fromCodePoint(code)
  return /[\r\n]/.test(character) ? ' ' : character
}

/** 解开一层转义。换行解成空格：这里只用来认密钥，一行还是一行。 */
export function unescapeOnce(value: string): string {
  return value.replace(escapedCharacter, (match, braced?: string, four?: string, two?: string, letter?: string, hex?: string, decimal?: string, name?: string) => {
    if (letter) return /[a-z]/.test(letter) ? ' ' : letter
    if (name) return plainEscapes[name]
    return decimal ? toCharacter(Number(decimal), match) : toCharacter(Number.parseInt(braced ?? four ?? two ?? hex ?? '', 16), match)
  })
}

// 已经遮过的再遮一遍，外面的引号会变，不算又遮了新的。
const maskWithQuotes = /["']?\[(?:REDACTED|已隐去)\]["']?/g

function sameShown(left: string, right: string): boolean {
  return left === right || left.replace(maskWithQuotes, redacted) === right.replace(maskWithQuotes, redacted)
}

const maximumDepth = 3
// 一整串不断开又这么长的不会是给人看的字。整串换掉，不解开：解几兆的内容会卡住主进程。
const maximumRun = 20_000
// A diagnostic can contain 200 KB of ordinary letters without whitespace.
// Still bound the work on arbitrary multi-megabyte input from a child process.
const maximumLetterRun = 256 * 1024
// 先取一整段再看里面有没有编码：写成一条规则，没有编码的长行要从每一处都读到头。
const unbrokenRun = /[^\s"'<>]+/g
const encodedByte = /(?:%[0-9A-F]{2})+/gi
// 名字之间用 `/`、`-`、`_` 连着的一长串也在这个范围里，是不是真的编码过，解开看读不读得通。
// `pwd=x` is only five bytes (seven unpadded base64 characters). Short
// printable fragments alone are weak evidence: only hide them on a positive
// secret match, never because a few bytes of a hash happen to be readable.
const packedRun = /[A-Za-z0-9+/_-]{4,}={0,2}/g
const hexRun = /[0-9a-f]{6,}/gi
// 按字节看：看得见的英文、换行，和 UTF-8 里两三个字节的字。随机内容连着十六个字节都落在这里面，几乎不会有。
const readableBytes = /(?:[\t\n\r\x20-\x7e]|[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2})+/g
const minimumReadableBytes = 5
const minimumOpaqueBytes = 16

/** 中文一大段没有空格很正常，只有编码那几种字连着这么长的才算。 */
function hasHugePack(run: string): boolean {
  for (const [part] of run.matchAll(/[A-Za-z0-9+/_=-]+/g)) {
    if (part.length > maximumRun && (part.length > maximumLetterRun || /[^A-Za-z]/.test(part))) return true
  }
  return false
}

export function decodePercent(value: string): string {
  return value.replace(encodedByte, (bytes) => Buffer.from(bytes.replaceAll('%', ''), 'hex').toString('utf8'))
}

/** 前后可能粘着别的字，所以每种对齐都试。短片段必须整段可读，或者确实带着敏感值。 */
function hidesPacked(run: string, hideAll: boolean, sensitive: (text: string) => boolean): boolean {
  if (run === 'REDACTED' || run === 'REDACTED_EMAIL' || run === 'TRUNCATED') return false
  function check(body: Buffer, complete: boolean): boolean {
    for (const [piece] of body.toString('latin1').matchAll(readableBytes)) {
      const whole = complete && piece.length === body.length
      if (piece.length < (whole ? 3 : minimumReadableBytes)) continue
      if (hideAll && (piece.length >= minimumOpaqueBytes || (whole && piece.length >= minimumReadableBytes))) return true
      if (sensitive(Buffer.from(piece, 'latin1').toString('utf8'))) return true
    }
    return false
  }
  for (let offset = 0; offset < 4 && (!offset || run.length - offset >= 7); offset++) {
    const body = Buffer.from(run.slice(offset), 'base64')
    const complete = offset === 0 && body.length < minimumOpaqueBytes &&
      body.toString('base64url') === run.replace(/={1,2}$/, '').replaceAll('+', '-').replaceAll('/', '_')
    if (check(body, complete)) return true
  }
  for (const [digits] of run.matchAll(hexRun)) {
    if (check(Buffer.from(digits, 'hex'), digits.length === run.length && digits.length % 2 === 0)) return true
    if (digits.length > 10 && check(Buffer.from(digits.slice(1), 'hex'), false)) return true
  }
  return false
}

export interface WrappedSecretOptions {
  /** 照原样打印时怎么遮。解开以后遮了跟没遮不一样，就是里面有要遮的。 */
  readonly redactPlain?: (value: string) => string
  /** 解开以后读得通的一律遮掉，不管里面是什么。诊断包用：里面可能是聊天内容。 */
  readonly hideAllPacked?: boolean
  /** 解开以后才看得出写着别的不能留的（个人目录、人名）。转义过的整行换成解开的，交给后面的规则。 */
  readonly mentions?: (decoded: string) => boolean
}

const privacyMarkers = [redacted, '[已隐去]', '[REDACTED_EMAIL]', '[REDACTED_URL]', '[TRUNCATED]', '[ABSOLUTE_PATH]', '[USER]', '[CODEX_HOME]', '[MEDIA]']

/** 已脱敏的内容优先停在空白处。中文长段落没有空格时也要留出正文，别把记号或代理对切开。 */
export function cutAtBreak(value: string, maximum: number): string {
  if (maximum <= 0) return ''
  if (value.length <= maximum) return value
  const head = value.slice(0, maximum)
  const boundary = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'), head.lastIndexOf('\t'))
  if (boundary > 0) return head.slice(0, boundary)
  // Keep the original fail-closed behaviour for a single short opaque token.
  if (value.length <= 256 && /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9+/_=-]+$/.test(value)) return ''
  const mark = head.lastIndexOf('[')
  if (mark >= 0 && privacyMarkers.some((text) => value.startsWith(text, mark) && mark + text.length > maximum)) return head.slice(0, mark)
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head
}

/**
 * 遮掉包了一层的密钥。编码过的内容整段换掉，不解开写回去：解开的字没有别的规则再看一遍。
 */
export function redactWrappedSecrets(value: string, options: WrappedSecretOptions = {}): string {
  // An entire oversized blob has no neighbouring text to keep. Recognise
  // it before repeatedly scanning megabytes for individual fields.
  if (value.length > maximumLetterRun && !/[^A-Za-z0-9+/_%-]/.test(value)
    && (!value.includes('%') || /%[0-9a-f]{2}/i.test(value))) return redacted
  const redactPlain = options.redactPlain ?? redactSecretPatterns

  function hides(decoded: string, depth: number): boolean {
    return maskEmailAddresses(decoded) !== decoded || redactAt(decoded, depth + 1) !== decoded
  }

  /** 解开一层再看：密钥、名字里的字写成 \u0073、\/ 时，不解开认不出。 */
  function redactEscapedLine(line: string, depth: number): string {
    const decoded = unescapeOnce(line)
    if (decoded === line) return line
    const shown = redactAt(decoded, depth + 1)
    return sameShown(shown, decoded) && !(options.mentions?.(decoded) && !options.mentions(line)) ? line : shown
  }

  function redactPercent(run: string, depth: number): string {
    // 网址里只换编码过的那一个参数，地址和别的参数留着。
    const parts = run.replace(/[^?&=#]+/g, (part) => {
      const decoded = decodePercent(part)
      return decoded !== part && (hides(decoded, depth) || hides(decoded.replaceAll('+', ' '), depth)) ? redacted : part
    })
    // 名字和值分在等号两边时，单看哪一段都不像。
    const whole = decodePercent(parts)
    return whole !== parts && hides(whole, depth) ? redacted : parts
  }

  function redactAt(text: string, depth: number): string {
    const plain = redactEscapedFields(redactPlain(text))
    if (depth >= maximumDepth) return plain
    return plain
      .replace(unbrokenRun, (run) => {
        const encoded = /%[0-9A-F]{2}/i.test(run)
        if (run.length > maximumRun && (encoded || hasHugePack(run))) return redacted
        return encoded ? redactPercent(run, depth) : run
      })
      .replace(packedRun, (run) => {
        // Fewer than five bytes can only match a caller's explicit values.
        if (run.length < 7 && !options.redactPlain && !options.mentions) return run
        return hidesPacked(run, options.hideAllPacked === true,
          (piece) => hides(piece, depth) || !!options.mentions?.(piece)) ? redacted : run
      })
      .replace(/[^\r\n]+/g, (line) => redactEscapedLine(line, depth))
  }

  return redactAt(value, 0)
}
