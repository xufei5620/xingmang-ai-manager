import { redactDiagnosticText } from '../diagnostics-redaction'
import { maskEmailAddresses, redactSecretPatterns } from '../redaction-patterns'
import { cutAtBreak, decodePercent, redactWrappedSecrets, unescapeOnce } from '../wrapped-secrets'

// 诊断包、运行日志页、联系客服那份报告共用的一道。先走全仓那张密钥样式表和目录替换
// （redaction-patterns.ts、diagnostics-redaction.ts），再补只有这里才要管的几样：
// 别人目录下的绝对路径、单独出现的本机用户名和电脑名、对象存储签名、机器人凭据。

export const bundleRedactorVersion = 4

export interface BundleRedactionContext {
  readonly userHome: string
  readonly codexHome: string
  /** 本机登录名、电脑名。目录名跟登录名不一样时两个都给。 */
  readonly identityNames: readonly string[]
  /** 各工具配置里真写着的密钥、客户自己的 DeepSeek 密钥。 */
  readonly secrets: readonly string[]
}

export interface BundleRedactor {
  text(value: string): string
  /** 整个对象过一遍：键名像密钥的值整个拿掉，其余字符串逐个过 text。普通单词的键名是代码写死的，原样留着。 */
  value(value: unknown): unknown
  /** 写进包里之前最后核对：还能找到已知的密钥或个人目录就回 false。 */
  isClean(value: string): boolean
}

const redacted = '[REDACTED]'
// 一条日志没有这么长。再长的只留前面：几兆的内容要处理好几秒，这段时间软件是卡住的。
const maximumValue = 200_000
const userLabel = '[USER]'

// 对象存储的临时签名（COS 的 q-*、S3 / R2 的 X-Amz-*）。整段网址的查询参数前面已经整个拿掉，
// 这里管的是单独打印出来的参数。
// 参数名限了长度：不限的话，`x-amz-` 连着重复的一长行要从每一处都找到行尾，会卡住主进程。真的参数名都短得多。
const signedUrlParameter = /\b((?:q-(?:sign-[a-z-]{1,128}|signature|ak|key-time|header-list|url-param-list)|x-amz-[a-z-]{1,128}|x-cos-security-token|OSSAccessKeyId|Signature)=)[^&\s"'<>]+/gi

// 公用那一步只拿掉 http 网址的参数。这里管其余的：相对地址、别的协议、`#` 后面的一截，整个拿掉。
const addressParameters = /([?#])(?=[A-Za-z0-9_.~[\]%-]{1,64}=)[^\s"'<>`，。；）]+/g
// 单独打印出来的一串 `a=1&b=2`（表单、回调的内容）：名字留着，值不留。单个的 `code=EACCES` 不算。
const bareParameters = /(?<![\w.&-])[\w.-]{1,64}=[^&=\s"'<>]*=*(?:&[\w.-]{1,64}=[^&=\s"'<>]*=*)+/g

function redactParameters(value: string): string {
  return value
    .replace(addressParameters, `$1${redacted}`)
    .replace(bareParameters, (list) => list.replace(/=[^&]*/g, `=${redacted}`))
}

function redactPlainSecrets(value: string): string {
  return redactParameters(redactSecretPatterns(value))
}

// 飞书的 app id 和按前缀认的 tenant / user access token。app_secret、tenant_access_token、bot_token
// 这类带名字的由公用表的字段规则管。
const botCredentialShapes = [/\bcli_[a-f0-9]{12,}\b/gi, /\b[tu]-[A-Za-z0-9._-]{24,}(?![A-Za-z0-9_-])/g]

const embeddedMedia = /\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,[A-Za-z0-9+/=%_-]*/gi

// 目录名里可以有空格，所以“某一段后面还跟着分隔符”就算目录；最后一段到空白为止。
// 分隔符连写（JSON 里转义过的 `\\`）算一个。每一段都不含分隔符，读一遍就完，不会反复回头。
const windowsPath = /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]{1,4}|\\{2,4}(?=[^\\/\s]))(?:[^\\/:*?"<>|\r\n]{1,255}[\\/]{1,4}){0,64}[^\\/:*?"'<>|\r\n\s,;)\]}，。；）]{0,255}/g
// Mac、Linux 的路径没有盘符。认得的开头写在哪儿都算；别的开头要前面是空白、引号、括号、等号、冒号，
// 不然“安装/修复/更新”这种中文也会被当成路径。接口地址（/v1/…、/api/…）留着，查问题要看。
const posixDirectories = '(?:\\/{1,2}[^/:*?"<>|\\r\\n]{1,255}(?=\\/))*\\/{1,2}[^/:*?"\'<>|\\r\\n\\s,;)\\]}，。；）]{0,255}'
const posixPath = new RegExp(`(?<![A-Za-z0-9._~\\]%/-])\\/(?:Users|home|root|Volumes|private|var|tmp|opt|mnt|media|run|srv|data|storage|nfs|export|workspace|Library|Applications)${posixDirectories}`, 'g')
const otherPosixPath = new RegExp(`(?<=^|[\\s"'\`(\\[{=:：（“])\\/(?!v\\d+\\b|api\\b|\\/)[^/:*?"'<>|\\r\\n\\s,;)\\]}，。；）]{1,255}${posixDirectories}`, 'gm')

// 路径里紧跟在这几个目录后面的一段就是人名（或者写着人名的盘名），后面还有没有内容都不留。
// 名字里可以有空格；停在这一层时后面可能还接着说话，宁可多去掉几个字，但不越过下一个路径的开头。
const personalFolder = /([\\/]{1,4}(?:Users|Documents and Settings|home|Volumes|media)[\\/]{1,4})(?:(?!\s+(?:[A-Za-z]:[\\/]|[\\/]))[^\\/:*?"<>|\r\n,;，。；）)\]}]){1,255}/gi

// 前面已经换成 ~ 这类记号的个人目录：下面的文件夹名、文件名还是客户自己起的。
const labelledPath = /(~|%USERPROFILE%|\[CODEX_HOME\])((?:[\\/]{1,4}[^\\/:*?"<>|\r\n]{1,255}(?=[\\/])){0,64}[\\/]{1,4}[^\\/:*?"'<>|\r\n\s,;)\]}，。；）]{0,255})/gi
const knownDirectories: ReadonlySet<string> = new Set([
  '.codex', '.claude', '.grok', '.gemini', '.config', '.local', '.npm', '.xingmang', 'appdata', 'local', 'roaming', 'programs', 'library',
  'application support', 'npm', 'node_modules', 'bin', 'temp', 'logs', 'sessions', 'skills', 'plugins', 'packages', 'microsoft',
])
// 只有这些名字是软件自己定的，说得出是哪份设置、哪个程序出错。其余的文件名是客户起的，只留后缀。
const knownFile = /^(?:(?:config|auth|settings|settings\.local|managed-settings|\.?credentials|\.claude|claude_desktop_config|package|gateway)\.(?:json|toml|sh)|\.env|AGENTS\.md|CLAUDE\.md|GEMINI\.md|(?:node|npm|npx|git|python3?|py|codex|claude|grok|agy|cmd|powershell|pwsh|winget|msiexec|explorer|bash|zsh)(?:\.(?:exe|cmd|ps1|bat))?)$/i
// 文件名里也会有空格：有后缀的读到后缀为止，读不到的到空白为止。
const spacedFileTail = /^(?:(?!\s[A-Za-z]:)[^\\/:*?"<>|\r\n]){0,120}?\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/

const secretKeyName = /(?:api[_-]?key|secret|token|password|passwd|cookie|credential|authorization|private[_-]?key)s?$/i

const plainKeyName = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 编码过的分隔符（可能编码了不止一次）还原，后面的路径规则才认得出。别的字符不动，不会解出新的内容。 */
function restoreSeparators(value: string): string {
  return value
    .replace(/%(?:25)+(?=[0-9A-F]{2})/gi, '%')
    .replace(/%5C/gi, '\\')
    .replace(/%2F/gi, '/')
    .replace(/%3A/gi, ':')
    // file: 网址去掉开头就是普通路径；写着主机名的是网络共享。
    .replace(/file:\/\/(?:localhost(?=\/)|\/(?=[A-Za-z]:)|(?=\/))/gi, '')
    .replace(/file:\/\/(?=[^/\s])/gi, '\\\\')
}

function fileLabel(name: string): string {
  if (!name) return ''
  if (name.startsWith(userLabel.slice(0, -1))) return `/${userLabel.slice(0, -1)}`
  if (knownFile.test(name)) return `/${name}`
  return `/[文件]${/\.[A-Za-z0-9]{1,8}$/.exec(name)?.[0] ?? ''}`
}

/** 换掉每一处路径，并把文件名里空格后面的那一截一起收走。 */
function replacePaths(value: string, pattern: RegExp, label: (match: RegExpExecArray, fileName: string) => string): string {
  const scan = new RegExp(pattern)
  let result = ''
  let kept = 0
  for (let match = scan.exec(value); match; match = scan.exec(value)) {
    const start = match.index
    const end = start + match[0].length
    if (match[0].length === 0) {
      scan.lastIndex += 1
      continue
    }
    const last = match[0].split(/[\\/]+/).at(-1) ?? ''
    // 后面只有是空格时才可能还是文件名；已经读到后缀的不再往后找。
    const tail = last && value[end] === ' ' && !/\.[A-Za-z0-9]{1,8}$/.test(last) ? spacedFileTail.exec(value.slice(end, end + 160))?.[0] ?? '' : ''
    result += value.slice(kept, start) + label(match, last + tail)
    kept = end + tail.length
    scan.lastIndex = kept
  }
  return result + value.slice(kept)
}

function absoluteLabel(_match: RegExpExecArray, fileName: string): string {
  return `[ABSOLUTE_PATH]${fileLabel(fileName)}`
}

/** 停在那个目录这一层时，点后面的是人名或电脑名，不是后缀。 */
function neighbourLabel(match: RegExpExecArray, fileName: string): string {
  return /[\\/]/.test(match[1]) ? absoluteLabel(match, fileName) : '[ABSOLUTE_PATH]'
}

function labelledPathLabel(match: RegExpExecArray, fileName: string): string {
  const directories = match[2].split(/[\\/]+/).slice(1, -1).map((name) => knownDirectories.has(name.toLowerCase()) ? name : '…')
  const shown = directories.filter((name, index) => name !== '…' || directories[index - 1] !== '…')
  return [match[1], ...shown].join('/') + fileLabel(fileName)
}

function identityVariants(names: readonly string[]): string[] {
  const variants = new Set<string>()
  for (const raw of names) {
    const name = raw.trim()
    if (!name) continue
    variants.add(name)
    // file: 网址和命令行回显里会编码。
    variants.add(encodeURIComponent(name))
    // Windows 的短文件名：`Administrator` 写成 `ADMINI~1`。
    const short = name.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 6)
    if (short.length === 6 || /\s/.test(name)) variants.add(`${short}~1`)
  }
  return [...variants].sort((left, right) => right.length - left.length)
}

function identityPatterns(names: readonly string[]): RegExp[] {
  return identityVariants(names).flatMap((name) => {
    // 一两个字母的登录名（「a」）单独出现时没法跟普通字母分开，只在路径里换，那由上面的路径规则管。
    if (/^[\x20-\x7e]*$/.test(name)) {
      return name.length < 3 ? [] : [new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, 'gi')]
    }
    return [new RegExp(escapeRegExp(name), 'giu')]
  })
}

// 公用那一步只认前后有分隔的个人目录，前后粘着别的字（报错里把两段拼在一起）时不认。这里不看前后，
// 斜杠写成哪种、写几个都算。
function homeSource(userHome: string): string | null {
  const segments = userHome.split(/[\\/]+/).filter(Boolean)
  if (userHome.length <= 3 || segments.length === 0) return null
  const lead = /^[\\/]/.test(userHome) ? '[\\\\/]{1,4}' : ''
  return lead + segments.map(escapeRegExp).join('[\\\\/]{1,4}')
}

// 个人目录后面紧跟着名字里会有的字，就是另一个目录：`li` 后面的 `lina`、Windows 自己起的“名字.电脑名”、`.codex2`。
// 只换掉前半截会把别人名字的后半截留下来，所以整条路径一起换掉。句子结尾的句号不算。
// 名字里也会有空格，后面还跟着分隔符的才算目录。
const neighbourName = '(?=[\\p{L}\\p{N}_~-]|\\.[^\\s"\'<>|)\\]},;]|[ ][^\\\\/:*?"<>|\\r\\n]{0,120}[^\\\\/:*?"<>|\\s][\\\\/])'
const neighbourRest = '(?:[^\\\\/:*?"<>|\\r\\n]{1,255}[\\\\/]{1,4}){0,64}[^\\\\/:*?"\'<>|\\r\\n\\s,;)\\]}，。；）]{0,255}'

function neighbourPattern(source: string): RegExp {
  return new RegExp(`${source}${neighbourName}(${neighbourRest})`, 'giu')
}

// `~lina/…`、`[CODEX_HOME]2\…`：记号后面粘着字，说的是另一个目录。原文里自己写成 `~名字/` 的也算。
const gluedLabel = /(?<![A-Za-z0-9])(?:~|%USERPROFILE%|\[CODEX_HOME\])[\p{L}\p{N}._-][^\\/\s"]{0,254}(?=[\\/])/giu
// 写进包里的是 JSON，换行也是反斜杠开头，不能当成分隔符。
const gluedLabelLeft = /(?<![A-Za-z0-9])(?:~|%USERPROFILE%|\[CODEX_HOME\])[\p{L}\p{N}._-][^\\/\s"]{0,254}(?:\/|\\\\|\\(?![nrtbfu"]))/iu

export function createBundleRedactor(context: BundleRedactionContext): BundleRedactor {
  const secrets = [...new Set(context.secrets.map((entry) => entry.trim()).filter((entry) => entry.length >= 6))]
  const homeName = context.userHome.split(/[\\/]+/).filter(Boolean).at(-1) ?? ''
  const names = [...new Set([homeName, ...context.identityNames])]
  const patterns = identityPatterns(names)
  const homes = [[context.codexHome, '[CODEX_HOME]'], [context.userHome, '~']].flatMap(([directory, label]) => {
    const source = homeSource(directory)
    return source ? [{ label, pattern: new RegExp(source, 'giu'), neighbour: neighbourPattern(source) }] : []
  })
  const secretForms = secrets.flatMap((entry) => [entry, encodeURIComponent(entry)])

  function hideKnownSecrets(value: string): string {
    return secretForms.reduce((rest, secret) => rest.replaceAll(secret, redacted), value)
  }

  function text(value: string): string {
    let result = cutAtBreak(value, maximumValue).replace(embeddedMedia, '[MEDIA]')
    if (value.length > maximumValue) result += ' [TRUNCATED]'
    // 先去密钥：密钥里带斜杠时，后面换路径会把它拆开，就认不出来了。
    result = hideKnownSecrets(result)
    // 编码过的要在还原分隔符之前看：还原了一半就解不开了。
    result = redactWrappedSecrets(result, {
      redactPlain: (plain) => redactPlainSecrets(hideKnownSecrets(plain)),
      hideAllPacked: true,
      mentions: (decoded) => homes.some(({ pattern }) => decoded.search(pattern) !== -1) || patterns.some((pattern) => decoded.search(pattern) !== -1),
    })
    result = restoreSeparators(result)
    for (const { label, pattern, neighbour } of homes) {
      result = replacePaths(result, neighbour, neighbourLabel)
      result = result.replace(pattern, label)
    }
    result = result.replace(personalFolder, `$1${userLabel}`)
    for (const pattern of [windowsPath, posixPath, otherPosixPath]) result = replacePaths(result, pattern, absoluteLabel)
    result = replacePaths(result, labelledPath, labelledPathLabel)
    result = redactDiagnosticText(result, { userHome: context.userHome, codexHome: context.codexHome, sensitiveValues: secretForms })
    result = result.replace(signedUrlParameter, `$1${redacted}`)
    for (const shape of botCredentialShapes) result = result.replace(shape, redacted)
    for (const pattern of patterns) result = result.replace(pattern, userLabel)
    result = result.replace(gluedLabel, userLabel)
    return maskEmailAddresses(result)
  }

  function redactValue(input: unknown, depth: number): unknown {
    if (typeof input === 'string') return text(input)
    if (typeof input === 'number') return Number.isFinite(input) ? input : null
    if (typeof input === 'boolean' || input === null) return input
    if (depth >= 8) return '[TRUNCATED]'
    if (Array.isArray(input)) return input.map((entry) => redactValue(entry, depth + 1))
    if (typeof input === 'object') {
      return Object.fromEntries(Object.entries(input).map(([key, entry]) => [
        plainKeyName.test(key) ? key : text(key),
        secretKeyName.test(key) && typeof entry === 'string' ? redacted : redactValue(entry, depth + 1),
      ]))
    }
    return null
  }

  function isClean(value: string): boolean {
    const unescaped = value.replaceAll('\\\\', '\\')
    const decoded = [unescapeOnce(value)]
    // 写进包里时又包了一层 JSON，里面原来就可能有两层。
    while (decoded.length < 4) decoded.push(unescapeOnce(decoded[decoded.length - 1]))
    const forms = [value, unescaped, restoreSeparators(unescaped), decodePercent(unescaped), ...decoded]
    return !gluedLabelLeft.test(value) && forms.every((form) => (
      !secrets.some((secret) => form.includes(secret)) && !homes.some(({ pattern }) => form.search(pattern) !== -1)
    ))
  }

  return { text, value: (input) => redactValue(input, 0), isClean }
}
