import { normalizeScreenText } from './screen-text'

/**
 * 往表格里填的公式。反过来列：每一个字都认得、只在这张表里算的才直接填，别的先问客户。
 * 公式能去外面取东西、能启动别的程序，填进去就可能把表里的内容带出去。
 */

/** 只拿格子里的数和字来算，去不了别处。加之前先查清楚它会不会打开链接、读别的文件、连外面。 */
const localFunctions: ReadonlySet<string> = new Set([
  'sum', 'average', 'count', 'counta', 'countblank', 'min', 'max', 'median', 'product', 'sumproduct', 'subtotal', 'round', 'roundup', 'rounddown', 'abs', 'int', 'mod', 'ceiling', 'floor', 'trunc', 'power', 'sqrt',
  'if', 'ifs', 'iferror', 'ifna', 'and', 'or', 'not', 'sumif', 'sumifs', 'countif', 'countifs', 'averageif', 'averageifs', 'maxifs', 'minifs', 'rank', 'large', 'small',
  'vlookup', 'hlookup', 'xlookup', 'lookup', 'index', 'match', 'row', 'column', 'rows', 'columns',
  'left', 'right', 'mid', 'len', 'trim', 'upper', 'lower', 'proper', 'text', 'value', 'concatenate', 'concat', 'textjoin', 'find', 'search', 'substitute', 'rept', 'exact',
  'date', 'year', 'month', 'day', 'today', 'now', 'weekday', 'datedif', 'days', 'edate', 'eomonth', 'networkdays', 'hour', 'minute', 'isblank', 'isnumber', 'istext', 'iserror',
])

const tokenKinds: ReadonlyArray<readonly [kind: string, pattern: string]> = [
  ['space', String.raw`\s+`],
  ['text', String.raw`"(?:[^"]|"")*"`],
  // 名字后面跟着括号就是函数，要排在格子前面：`log10(` 看着也像一个格子。
  ['call', String.raw`[a-z_\\][\w.\\]*\s*\(`],
  ['operand', String.raw`\$?[a-z]{1,3}\$?\d{1,7}(?![\w.!\[])`],
  ['column', String.raw`\$?[a-z]{1,3}:\$?[a-z]{1,3}(?![\w.!\[(])`],
  ['number', String.raw`\d+(?:\.\d+)?%?(?![\w.!\[])`],
  ['logical', String.raw`(?:true|false)(?![\w.!\[])`],
  ['close', String.raw`\)`],
  ['operator', String.raw`[-+*/^&=<>,;:(]`],
]
const tokens = new RegExp(tokenKinds.map(([kind, pattern]) => `(?<${kind}>${pattern})`).join('|'), 'y')

/** 从头到尾每一个字都认得，而且写完整了。没写完的后面还能接别的，也不算。 */
function isLocalFormula(line: string): boolean {
  let depth = 0
  let complete = false
  for (let position = 0; position < line.length;) {
    tokens.lastIndex = position
    const groups = tokens.exec(line)?.groups
    if (!groups) return false
    position = tokens.lastIndex
    if (groups.space) continue
    if (groups.call !== undefined) {
      if (!localFunctions.has(groups.call.replace(/\s*\($/, ''))) return false
      depth += 1
      complete = false
    } else if (groups.close) {
      depth -= 1
      if (depth < 0) return false
      complete = true
    } else if (groups.operator) {
      if (groups.operator === '(') depth += 1
      complete = false
    } else {
      complete = true
    }
  }
  return complete && depth === 0
}

/** 只有数字和符号的，电话、负数、日期都是。 */
const numbersOnly = /^[+-][\d\s.,%()/-]*\d[\d\s.,%()/-]*$/
/** 一整行都是同一个符号，是用来分段的线。 */
const divider = /^(?:={3,}|\+{3,}|-{3,})$/
const formulaStart = /^[=+\-@]/

function looksLikeFormula(line: string): boolean {
  return formulaStart.test(line) && !numbersOnly.test(line) && !divider.test(line)
}

/** 函数、别的程序（`|`）、别的文件和别的表（`[ ] ' ! \`）、网址。等号换成加号、减号、`@` 开头，表格照样当公式算。 */
const reachesOutside = /[|[\]'!\\]|[a-z_.][\w.]*\s*\(|:\/\/|www\./

function isHarmlessLine(line: string): boolean {
  if (!looksLikeFormula(line) || isLocalFormula(line)) return true
  // “- 第一条”“@张三”也是这几个符号开头。等号开头的一定是公式，这几个只要叫不了函数、去不了别处就行。
  return !line.startsWith('=') && /[^+\-@\s]/.test(line) && !reachesOutside.test(line)
}

/** 分两次填、换个次序填也躲不过去：不管写在哪一段里，这几个函数一出现就问。 */
const reachingCall = /(?:^|[^a-z_])(?:hyperlink|webservice|filterxml|encodeurl|rtd|dde\w*|exec|call|register(?:\.id)?|image|import(?:data|xml|html|range|feed))\s*\(/

/** 一格里只有符号：表格里常用“-”表示没有。 */
const symbolsOnly = /^[=+\-@\s]*$/
/** 调别的程序的写法，不管前面隔着什么。 */
const buriedCommand = /[=+\-@][^|]*\|[^|]*!/

/** 逗号、分号、引号隔开的一行会被表格拆成好几格，公式可能藏在中间那一格，每一格都按一行看。整行就是一条公式的不拆。 */
function hidesFormula(line: string): boolean {
  if (buriedCommand.test(line)) return true
  if (looksLikeFormula(line) && isLocalFormula(line)) return false
  return line.split(/[,;"]/).slice(1).map((cell) => cell.trim()).some((cell) => !symbolsOnly.test(cell) && !isHarmlessLine(cell))
}

/**
 * 这一次填的字要不要先问。`existing` 是那个框里原来的字，读不到给 null；`replace` 是先清掉原来的。
 * 接在原来的字后面填时，两段拼起来才是完整的公式，只看这一段看不出来，所以跟公式沾边的都问。
 */
export function mayReachOutside(text: string, existing: string | null, replace: boolean): boolean {
  const written = text.split('\n')
  // 接着填的，跟前面最后一行拼起来再看一遍：前一段停在“茶杯,=”，这一段接上去才是公式。
  const joined = !replace && existing ? [`${existing.split('\n').at(-1)}${written[0]}`] : []
  const lines = [...written, ...joined].map(normalizeScreenText)
  if (lines.some((line) => !isHarmlessLine(line) || reachingCall.test(line) || hidesFormula(line))) return true
  if (replace) return false
  const starts = looksLikeFormula(lines[0])
  if (existing === null) return starts
  const before = normalizeScreenText(existing)
  return looksLikeFormula(before) || (before !== '' && starts)
}

/** 助手照同样的词表和写法再核一遍，见 agent-rules.test-support.ts。 */
export const formulaRules = {
  localFunctions: [...localFunctions], tokens: tokenKinds, numbersOnly: numbersOnly.source, divider: divider.source, start: formulaStart.source, reachesOutside: reachesOutside.source,
  reachingCall: reachingCall.source, buriedCommand: buriedCommand.source, symbolsOnly: symbolsOnly.source,
}
