import { redactSecretPatterns, SECRET_FIELD_NAME } from './redaction-patterns'

// 公用那张表（redaction-patterns.ts）认的是照原样打印的密钥。这里补外面又包了一层的：转义过的 JSON、
// 编码过的内容。没有直接加进那张表：它还被拿来判断“这个名字、这条命令里有没有密钥”，要认得快、认得窄。

const redacted = '[REDACTED]'

// 引号的几种包法：前面带反斜杠（几层都算）、写成 \u0022、写成网页里的 &quot;。
const wrappedQuote = '\\\\+["\']|\\\\*u00(?:22|27)|&quot;|&#(?:34|39);'
const wrappedSecretField = new RegExp(`${SECRET_FIELD_NAME}(${wrappedQuote})\\s*[:=]\\s*\\1`, 'gi')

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
// 先取一整段再看里面有没有编码：写成一条规则，没有编码的长行要从每一处都读到头。
const unbrokenRun = /[^\s"'<>]+/g
const encodedByte = /(?:%[0-9A-F]{2})+/gi
// 名字之间用 `/`、`-`、`_` 连着的一长串也在这个范围里，是不是真的编码过，解开看读不读得通。
const packedRun = /[A-Za-z0-9+/_-]{20,}={0,2}/g
const hexRun = /[0-9a-f]{32,}/gi
// 按字节看：看得见的英文、换行，和 UTF-8 里两三个字节的字。随机内容连着十六个字节都落在这里面，几乎不会有。
const readableBytes = /(?:[\t\n\r\x20-\x7e]|[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2})+/g
const minimumReadableBytes = 16

/** 中文一大段没有空格很正常，只有编码那几种字连着这么长的才算。 */
function hasHugePack(run: string): boolean {
  return run.split(/[^A-Za-z0-9+/_=-]/).some((part) => part.length > maximumRun)
}

export function decodePercent(value: string): string {
  return value.replace(encodedByte, (bytes) => Buffer.from(bytes.replaceAll('%', ''), 'hex').toString('utf8'))
}

/** 解开以后读得通的几段。前后可能粘着别的字，所以每种对齐都试。 */
function readablePieces(run: string): string[] {
  const bodies = [0, 1, 2, 3].map((offset) => Buffer.from(run.slice(offset), 'base64'))
  for (const [digits] of run.matchAll(hexRun)) bodies.push(Buffer.from(digits, 'hex'), Buffer.from(digits.slice(1), 'hex'))
  return bodies.flatMap((body) => (body.toString('latin1').match(readableBytes) ?? [])
    .filter((piece) => piece.length >= minimumReadableBytes)
    .map((piece) => Buffer.from(piece, 'latin1').toString('utf8')))
}

export interface WrappedSecretOptions {
  /** 照原样打印时怎么遮。解开以后遮了跟没遮不一样，就是里面有要遮的。 */
  readonly redactPlain?: (value: string) => string
  /** 解开以后读得通的一律遮掉，不管里面是什么。诊断包用：里面可能是聊天内容。 */
  readonly hideAllPacked?: boolean
  /** 解开以后才看得出写着别的不能留的（个人目录、人名）。转义过的整行换成解开的，交给后面的规则。 */
  readonly mentions?: (decoded: string) => boolean
}

/** 太长的只留前面一截，停在空白处：断在密钥中间就认不出来了。 */
export function cutAtBreak(value: string, maximum: number): string {
  if (value.length <= maximum) return value
  const head = value.slice(0, maximum)
  return head.slice(0, Math.max(0, head.lastIndexOf(' '), head.lastIndexOf('\n')))
}

/**
 * 遮掉包了一层的密钥。编码过的内容整段换掉，不解开写回去：解开的字没有别的规则再看一遍。
 */
export function redactWrappedSecrets(value: string, options: WrappedSecretOptions = {}): string {
  const redactPlain = options.redactPlain ?? redactSecretPatterns

  function hides(decoded: string, depth: number): boolean {
    return redactAt(decoded, depth + 1) !== decoded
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
        const pieces = readablePieces(run)
        return pieces.length > 0 && (options.hideAllPacked || pieces.some((piece) => hides(piece, depth) || options.mentions?.(piece))) ? redacted : run
      })
      .replace(/[^\r\n]+/g, (line) => redactEscapedLine(line, depth))
  }

  return redactAt(value, 0)
}
