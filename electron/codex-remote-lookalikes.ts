import { SECRET_FIELD_NAME } from './redaction-patterns'

// 手机上问命令之前，有一段要遮的就不问（codex-remote-service.ts 的 inspectCommandDisplay）。公用那张表按名字认，
// 名字后面跟的不是密钥时也会遮：搜代码的 rg "token:"、sort --key=2、网址里的 ?page_token=2。这里只认这三类，
// 把那个名字拆开再交给那张表看一遍；命令里别的地方照旧一处不放过。拿不准的一律不动，也就是照旧不问。

const searchCommands: ReadonlySet<string> = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'findstr'])
// 名字后面什么都没有，或者只有代码里的类型、常量这些词，到这一段（用 | 隔开）结尾为止。
const codeWord = '(?:string|number|boolean|str|any|unknown|null|undefined|None|true|false|Bearer|Basic|process\\.env|os\\.environ)'
const searchedField = new RegExp(`(${SECRET_FIELD_NAME})\\s*[:=]\\s*(?=${codeWord}?\\s*(?:\\\\?\\||$))`, 'gi')
// sort 的列号：--key=2、--key=2,2n。两位以内的数字不会是密钥。
const sortKey = /^--key(?==\d{1,2}(?:\.\d{1,2})?[bdfghiMnRrV]{0,3}(?:,\d{1,2}(?:\.\d{1,2})?[bdfghiMnRrV]{0,3})?$)/
const sortColumn = /^\d{1,2}(?:\.\d{1,2})?[bdfghiMnRrV]{0,3}(?:,\d{1,2}(?:\.\d{1,2})?[bdfghiMnRrV]{0,3})?$/
// 翻页参数后面是页码的才算；真的翻页令牌是一长串，照旧遮。引号后面还接着字的，是几段拼成的一个值，也不算。
const pageNumber = /([?&])(?:next_?)?page_?token=(?=\d{1,4}(?:[&#]|["']?(?:[ \t\n|;<>)]|$)))/gi

const quoted = /'[^']*'|"(?:[^"\\`$]|\\[^"\\`$]|\$(?![({]))*"/y
const bare = /(?:[^\s'"\\`$|;&<>()#]|\\[^\s'"]|\$(?=\w)|(?<=[^\s|;&<>])#)+/y
// shell 只拿空格、制表符和换行分词。全角空格这些在它看来是词里的字，碰到就读不准。
const separator = /[|;&\n]+|[<>](?!<)|[ \t]+/y
// Codex 给的命令外面常套一层：/bin/zsh -lc '…'。里面没有别的单引号时，按里面的读。
const shellWrapper = /^(\S*\b(?:ba|z)?sh\s+-l?c\s+')([^']*)'$/

interface ShellWord {
  readonly start: number
  readonly text: string
  /** 整个词就是一段：没有几段引号拼在一起。 */
  readonly single: boolean
}

function matchAt(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at
  return pattern.exec(text)?.[0] ?? ''
}

/** 按命令分好的词。有一处读不准（没收尾的引号、替换、注释、here-doc）就整条都不算。 */
function readCommands(text: string): ShellWord[][] | null {
  const commands: ShellWord[][] = [[]]
  let at = 0
  while (at < text.length) {
    const gap = matchAt(separator, text, at)
    if (gap) {
      if (/[|;&\n]/.test(gap)) commands.push([])
      at += gap.length
      continue
    }
    const start = at
    let pieces = 0
    for (let piece = matchAt(quoted, text, at) || matchAt(bare, text, at); piece; piece = matchAt(quoted, text, at) || matchAt(bare, text, at)) {
      at += piece.length
      pieces += 1
    }
    if (pieces === 0) return null
    commands[commands.length - 1].push({ start, text: text.slice(start, at), single: pieces === 1 })
  }
  return commands
}

function settleSearchWord(word: ShellWord): string {
  if (!word.single) return word.text
  const quote = /^['"]/.test(word.text) ? word.text[0] : ''
  const body = quote ? word.text.slice(1, -1) : word.text
  return `${quote}${body.replace(searchedField, '$1 ')}${quote}`
}

function settleCommand(words: readonly ShellWord[]): string[] {
  const name = words[0]?.text.split('/').at(-1) ?? ''
  const gitGrep = name === 'git' && words[1]?.text === 'grep'
  if (gitGrep || searchCommands.has(name)) {
    // 只认要搜的那个词：选项和选项后面的数字之后的第一个。再往后是文件名，不该长成这样。
    const pattern = words.findIndex((word, index) => index > (gitGrep ? 1 : 0) && !word.text.startsWith('-') && !/^\d+$/.test(word.text))
    // 没加引号的 password: 后面跟着一个不像文件的词，多半是想写在一起的密钥。
    const next = words[pattern + 1]?.text
    const splitValue = /^[^'"].*[:=]$/.test(words[pattern]?.text ?? '') && next !== undefined && !/^-|[/.]/.test(next)
    return words.map((word, index) => index === pattern && !splitValue ? settleSearchWord(word) : word.text)
  }
  if (name !== 'sort') return words.map((word) => word.text)
  return words.map((word, index) => word.text === '--key' && sortColumn.test(words[index + 1]?.text ?? '')
    ? '--column'
    : word.text.replace(sortKey, '--column'))
}

/** 看着像密钥、其实不是的那几处换个说法，别的一字不动。只用来判断，不拿去显示。 */
export function settleSecretLookalikes(command: string): string {
  const wrapped = shellWrapper.exec(command)
  if (wrapped) return `${wrapped[1]}${settleSecretLookalikes(wrapped[2])}'`
  const commands = readCommands(command)
  let settled = command
  if (commands) {
    settled = ''
    let copied = 0
    for (const words of commands) {
      const texts = settleCommand(words)
      words.forEach((word, index) => {
        settled += command.slice(copied, word.start) + texts[index]
        copied = word.start + word.text.length
      })
    }
    settled += command.slice(copied)
  }
  return settled.replace(pageNumber, '$1page=')
}
