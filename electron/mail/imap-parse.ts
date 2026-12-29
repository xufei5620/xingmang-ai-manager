export type ImapValue = string | Buffer | null | readonly ImapValue[]

export class ImapProtocolError extends Error {
  constructor() {
    super('邮箱服务器返回的内容无法识别')
    this.name = 'ImapProtocolError'
  }
}

// 正常的信套不到十层，几万层括号是用来撑爆调用栈的。
const MAX_DEPTH = 40
// 一封 FETCH 里还可能有许多短字段和空列表。按整条响应计，不给每一段重新分配额度。
const MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_VALUES = 16_384

// 单段至少要写到传输编码和大小；多段至少要有一个子项和类型。
function isBodyStructure(value: ImapValue | undefined): value is readonly ImapValue[] {
  return isImapList(value) && value.length >= (isImapList(value[0]) ? 2 : 7)
}

/** ResponseReader 已经把每封信的响应分开。只丢弃这一条，不能拿解析到一半的 UID 和正文继续拼。 */
export function parseImapResponse(segments: readonly (string | Buffer)[]): readonly ImapValue[] {
  const first = segments[0]
  if (typeof first !== 'string' || !/^\* +\d+ +FETCH\b/i.test(first)) return parseValues(segments)
  try {
    const values = parseValues(segments)
    const fields = values[3]
    if (values.length !== 4 || !isImapList(fields)) return []
    // 允许最后多一个 NIL，不能把缺值的字段当成完整响应。
    if (fields.length % 2 !== 0 && fields.at(-1) !== null) return []
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const name = fields[index]
      if (typeof name !== 'string') return []
      if (name.toUpperCase() === 'BODYSTRUCTURE' && !isBodyStructure(fields[index + 1])) return []
    }
    return values
  } catch (error) {
    if (error instanceof ImapProtocolError) return []
    throw error
  }
}

/**
 * 一条响应是几段文字，中间夹着原样数据。解析成嵌套的列表：括号是列表，NIL 是 null，
 * 带引号的和不带引号的都是字符串，原样数据是 Buffer。
 */
function parseValues(segments: readonly (string | Buffer)[]): readonly ImapValue[] {
  const root: ImapValue[] = []
  const stack: ImapValue[][] = [root]
  let bytes = 0
  let values = 0

  function push(value: ImapValue): void {
    values += 1
    if (values > MAX_VALUES) throw new ImapProtocolError()
    stack[stack.length - 1].push(value)
  }

  for (const segment of segments) {
    bytes += segment.length
    if (bytes > MAX_RESPONSE_BYTES) throw new ImapProtocolError()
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
  /** 同一组 ALTERNATIVE 的几个版本共用父段编号。最外层用空字符串。 */
  readonly alternative?: string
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

// 有些客户端只给了文件名，或者把长文件名拆成了 filename*0*、filename*1* 等几段。
function hasFileName(parameters: ImapValue | undefined): boolean {
  if (!isImapList(parameters)) return false
  for (let index = 0; index < parameters.length; index += 2) {
    if (/^(?:file)?name(?:\*(?:\d+\*?)?)?$/i.test(imapText(parameters[index]).trim())) return true
  }
  return false
}

function isAttachment(node: readonly ImapValue[], parameters: number, extensions: number): boolean {
  if (hasFileName(node[parameters])) return true
  for (let index = extensions; index < node.length; index += 1) {
    const field = node[index]
    if (isImapList(field) && (imapText(field[0]).trim().toLowerCase() === 'attachment' || hasFileName(field[1]))) return true
  }
  return false
}

/** 只认正文里的文字，附件、图片、转发进来的整封信都不下载。残缺的子项不占用备用正文的位置。 */
export function findMailTextParts(structure: ImapValue | undefined, onIncomplete?: () => void): readonly MailTextPart[] {
  const groups = new Map<string, MailTextPart[]>()
  let textParts = 0
  let visited = 0

  function visit(node: ImapValue | undefined, section: string, depth: number, alternative?: string): void {
    if (!isBodyStructure(node) || depth > MAX_DEPTH || visited >= MAX_VALUES || textParts >= 20) return onIncomplete?.()
    visited += 1
    if (isImapList(node[0])) {
      // 先排除整个附件，再进入子项。fetchText 只接受每段最多三位的编号。
      let children = 0
      while (isImapList(node[children])) {
        children += 1
        if (children > 999) return onIncomplete?.()
      }
      if (isAttachment(node, children + 1, children + 2)) return
      const subtype = imapText(node[children]).trim().toLowerCase()
      if (!subtype) return onIncomplete?.()
      const group = alternative ?? (subtype === 'alternative' ? section : undefined)
      for (let index = 0; index < children; index += 1) {
        if (textParts >= 20 || visited >= MAX_VALUES) return onIncomplete?.()
        visit(node[index], section ? `${section}.${index + 1}` : String(index + 1), depth + 1, group)
      }
      return
    }
    if (isAttachment(node, 2, 7)) return
    const type = imapText(node[0]).trim().toLowerCase()
    const subtype = imapText(node[1]).trim().toLowerCase()
    if (!type || !subtype) return onIncomplete?.()
    if (type !== 'text' || (subtype !== 'plain' && subtype !== 'html')) return
    const encoding = node[5] === null ? '7bit' : imapText(node[5]).trim().toLowerCase()
    const octets = imapText(node[6])
    if (!encoding || !/^\d+$/.test(octets) || !Number.isSafeInteger(Number(octets))) return onIncomplete?.()
    textParts += 1
    const key = alternative ?? section
    const versions = groups.get(key) ?? []
    versions.push({
      section: section || '1',
      kind: subtype,
      charset: readCharset(node[2]),
      encoding,
      size: Number(octets),
    })
    groups.set(key, versions)
  }

  visit(structure, '', 1)
  // 一封最多取两段。公司邮箱可能把提醒横幅作为独立的第一段，不能把另一个名额也用在它的副本上。
  if (groups.size > 1) {
    const candidates = [...groups].map(([alternative, versions]) => {
      if (versions.length === 1) return versions[0]
      const preferred = versions.find(({ kind, size }) => kind === 'html' && size > 0) ?? versions.find(({ size }) => size > 0) ?? versions[0]
      return { ...preferred, alternative }
    })
    if (candidates.length <= 2) return candidates
    // 多层网关会加不止一条横幅。优先保留较长的段，仍按原文顺序读，未读全一定标出。
    onIncomplete?.()
    const longest = [...candidates].sort((a, b) => b.size - a.size).slice(0, 2)
    return candidates.filter((part) => longest.includes(part))
  }
  const [group] = groups
  if (!group) return []
  const [alternative, parts] = group
  if (parts.length === 1) return parts
  if (parts.length > 2) onIncomplete?.()
  const plain = parts.find(({ kind }) => kind === 'plain')
  const html = parts.find(({ kind }) => kind === 'html')
  // 纯文字那份常常只有一句“请用支持网页的软件查看”，太短的先看网页那份。
  const selected = plain && html ? (plain.size < 80 ? [html, plain] : [plain, html]) : parts.slice(0, 2)
  return selected.map((part) => ({ ...part, alternative }))
}
