export type ImapValue = string | Buffer | null | readonly ImapValue[]

export class ImapProtocolError extends Error {
  constructor() {
    super('邮箱服务器返回的内容无法识别')
    this.name = 'ImapProtocolError'
  }
}

// 正常的信套不到十层，几万层括号是用来撑爆调用栈的。
const MAX_DEPTH = 40

/**
 * 一条响应是几段文字，中间夹着原样数据。解析成嵌套的列表：括号是列表，NIL 是 null，
 * 带引号的和不带引号的都是字符串，原样数据是 Buffer。
 */
export function parseImapResponse(segments: readonly (string | Buffer)[]): readonly ImapValue[] {
  const root: ImapValue[] = []
  const stack: ImapValue[][] = [root]

  function push(value: ImapValue): void {
    stack[stack.length - 1].push(value)
  }

  for (const segment of segments) {
    if (typeof segment !== 'string') {
      push(segment)
      continue
    }
    let index = 0
    while (index < segment.length) {
      const character = segment[index]
      if (character === ' ') {
        index += 1
      } else if (character === '(') {
        if (stack.length > MAX_DEPTH) throw new ImapProtocolError()
        const list: ImapValue[] = []
        push(list)
        stack.push(list)
        index += 1
      } else if (character === ')') {
        if (stack.length === 1) throw new ImapProtocolError()
        stack.pop()
        index += 1
      } else if (character === '"') {
        let text = ''
        index += 1
        while (index < segment.length && segment[index] !== '"') {
          if (segment[index] === '\\') index += 1
          text += segment[index] ?? ''
          index += 1
        }
        if (index >= segment.length) throw new ImapProtocolError()
        push(text)
        index += 1
      } else {
        const start = index
        let inBrackets = false
        // BODY[HEADER.FIELDS (FROM SUBJECT)] 方括号里的空格和圆括号是名字的一部分。
        while (index < segment.length && (inBrackets || !' ()"'.includes(segment[index]))) {
          if (segment[index] === '[') inBrackets = true
          else if (segment[index] === ']') inBrackets = false
          index += 1
        }
        const atom = segment.slice(start, index)
        push(atom.toUpperCase() === 'NIL' ? null : atom)
      }
    }
  }
  if (stack.length !== 1) throw new ImapProtocolError()
  return root
}

export function imapText(value: ImapValue | undefined): string {
  if (typeof value === 'string') return value
  return Buffer.isBuffer(value) ? value.toString('latin1') : ''
}

export function isImapList(value: ImapValue | undefined): value is readonly ImapValue[] {
  return Array.isArray(value)
}

export interface MailTextPart {
  /** BODY.PEEK[…] 里的编号，例如 1.2。 */
  readonly section: string
  readonly kind: 'plain' | 'html'
  readonly charset: string | null
  readonly encoding: string
  readonly size: number
}

function readCharset(parameters: ImapValue | undefined): string | null {
  if (!isImapList(parameters)) return null
  for (let index = 0; index + 1 < parameters.length; index += 2) {
    if (imapText(parameters[index]).toLowerCase() === 'charset') return imapText(parameters[index + 1]) || null
  }
  return null
}

/** 只认正文里的文字，附件、图片、转发进来的整封信都不下载。 */
export function findMailTextParts(structure: ImapValue | undefined): readonly MailTextPart[] {
  const parts: MailTextPart[] = []

  function visit(node: ImapValue | undefined, section: string): void {
    if (!isImapList(node) || parts.length >= 20) return
    if (isImapList(node[0])) {
      for (let index = 0; index < node.length && isImapList(node[index]); index += 1) {
        visit(node[index], section ? `${section}.${index + 1}` : String(index + 1))
      }
      return
    }
    const type = imapText(node[0]).toLowerCase()
    const subtype = imapText(node[1]).toLowerCase()
    if (type !== 'text' || (subtype !== 'plain' && subtype !== 'html')) return
    if (node.slice(7).some((extension) => isImapList(extension) && imapText(extension[0]).toLowerCase() === 'attachment')) return
    const size = Number(imapText(node[6]))
    parts.push({
      section: section || '1',
      kind: subtype,
      charset: readCharset(node[2]),
      encoding: imapText(node[5]).toLowerCase(),
      size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
    })
  }

  visit(structure, '')
  const plain = parts.find(({ kind }) => kind === 'plain')
  const html = parts.find(({ kind }) => kind === 'html')
  const found = [plain, html].filter((part) => part !== undefined)
  // 纯文字那份常常只有一句“请用支持网页的软件查看”，太短的先看网页那份。
  return plain && html && plain.size < 80 ? [html, plain] : found
}
