import { redactSecretPatterns, SECRET_FIELD_NAME } from './redaction-patterns'

// 公用那张表（redaction-patterns.ts）认的是照原样打印的密钥。这里补外面又包了一层的：转义过的 JSON、
// 编码过的内容。没有直接加进那张表：它还被拿来判断“这个名字、这条命令里有没有密钥”，要认得快、认得窄。

const redacted = '[REDACTED]'

// 引号的几种包法：前面带反斜杠（几层都算）、写成 \u0022、写成网页里的 &quot;。
const wrappedQuote = '\\\\+["\']|\\\\*u00(?:22|27)|&quot;|&#(?:34|39);'
// 值读到同一层的引号为止；更深一层的引号前面多一个反斜杠，不算。没有收尾的读到底：那是被截断的。
const wrappedSecretField = new RegExp(
  `(${SECRET_FIELD_NAME}(${wrappedQuote})\\s*[:=]\\s*)\\2(?:(?!(?<!\\\\)\\2)[\\s\\S])*`,
  'gi',
)

function redactEscapedFields(value: string): string {
  return value.replace(wrappedSecretField, (_match, name: string, quote: string) => `${name}${quote}${redacted}`)
}

const maximumDepth = 3
// 先取一整段再看里面有没有编码：写成一条规则，没有编码的长行要从每一处都读到头。
const unbrokenRun = /[^\s"'<>]+/g
const encodedByte = /(?:%[0-9A-F]{2})+/gi
// 名字之间用 `/`、`-`、`_` 连着的一长串也在这个范围里，是不是真的编码过，解开看读不读得通。
const packedRun = /[A-Za-z0-9+/_-]{20,}={0,2}/g
const hexRun = /[0-9a-f]{32,}/gi
// 按字节看：看得见的英文、换行，和 UTF-8 里两三个字节的字。随机内容连着十六个字节都落在这里面，几乎不会有。
const readableBytes = /(?:[\t\n\r\x20-\x7e]|[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2})+/g
const minimumReadableBytes = 16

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
}

/**
 * 遮掉包了一层的密钥。编码过的内容整段换掉，不解开写回去：解开的字没有别的规则再看一遍。
 */
export function redactWrappedSecrets(value: string, options: WrappedSecretOptions = {}): string {
  const redactPlain = options.redactPlain ?? redactSecretPatterns

  function hides(decoded: string, depth: number): boolean {
    return redactAt(decoded, depth + 1) !== decoded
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
      .replace(unbrokenRun, (run) => /%[0-9A-F]{2}/i.test(run) ? redactPercent(run, depth) : run)
      .replace(packedRun, (run) => {
        const pieces = readablePieces(run)
        return pieces.length > 0 && (options.hideAllPacked || pieces.some((piece) => hides(piece, depth))) ? redacted : run
      })
  }

  return redactAt(value, 0)
}
