// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).
import { appReleaseDownloadUrlFor } from '../app-download-page'
import { claudeDesktopOfflinePackagesUrlFor } from '../claude-desktop-install-failure'
import type { PackageSite } from '../package-site'
import { credentialArgumentValues, isSecretFree, isSensitiveField, maskEmailAddresses, redactSecretPatterns } from '../redaction-patterns'
import { sub2ApiSupportServiceUrl, supportServiceUrl } from '../relay-sites'
import { cutAtBreak, decodePercent, redactTruncatedSuffix, redactWrappedSecrets, unescapeOnce } from '../wrapped-secrets'

// 崩溃报告也会在启动时用到这里。只依赖文本规则和静态站点表，不加载诊断服务和它依赖的各个工具。

export const bundleRedactorVersion = 13

const hostLabel = /(?:[\w-]|\[(?:USER|REDACTED)\])+/
// 脱敏后的占位符、半遮的邮箱都可能在目录中。只在后面还有斜杠时认中文目录，避免吞掉网址后面的说明。
const unrelatedPath = /(?:(?:[\p{L}\p{M}\p{N}_.%~+*@;=()&-]|:(?!\/)|\[(?:USER|REDACTED|IP)\])*\/)*[\w.%~+*@-]*/iu

function packageReferences(labels: RegExp, ids: RegExp, hosts: RegExp, supportUrl: string): string {
  const boundary = String.raw`(?![\w-]|\.[\w-])`
  const address = String.raw`(?:https?://)?(?:${hosts.source})\.solov\.cc${boundary}(?::\d{1,5})?(?:/[\w./%~+-]*)?(?:\?\[REDACTED\])?`
  // 两站共用客服域名，路径末尾的标识也可能单独出现在旧日志里。
  const supportId = supportUrl.slice(supportUrl.lastIndexOf('/') + 1)
  const support = escapeRegExp(supportUrl) + '|' + escapeRegExp(supportId)
  return String.raw`${labels.source}|(?<![\w.-])(?:(?:${ids.source}|${support})${boundary}|${address})`
}

const otherPackageReferences: Readonly<Record<PackageSite, string>> = {
  xm: packageReferences(/历史账[号户]|历史站|老站|旧站/, /solov-api|sub2api|api-account|xingmang-manager-api/,
    /api(?:-direct)?|invoice-api|docs-sub/, sub2ApiSupportServiceUrl),
  api: packageReferences(/星芒账[号户]|星芒站/, /solov|new-api|xm-account|xingmang-manager/,
    /xm(?:-direct)?|invoice-xm|docs-new/, supportServiceUrl),
}

// 正文能否外带由原始分类决定。分类显示时仍要脱敏，不能用遮过的名字反推权限。
const plainMessageSources: ReadonlySet<string> = new Set([
  'main', 'window', 'config', 'updater', 'install', 'maintenance', 'system', 'network', 'account', 'display',
  'security', 'diagnostics', 'client-version', 'payment', 'invoice',
])

export function canIncludeLogMessage(source: string): boolean {
  return plainMessageSources.has(source)
}

export interface BundleRedactionContext {
  readonly userHome: string
  readonly codexHome: string
  /** 本机登录名、电脑名。目录名跟登录名不一样时两个都给。 */
  readonly identityNames: readonly string[]
  /** 各工具配置里真写着的密钥、客户自己的 DeepSeek 密钥。 */
  readonly secrets: readonly string[]
  /** 只在给客户看的日志和反馈中按包隐藏另一站。 */
  readonly packageSite?: PackageSite
  /** 经典诊断报告还用本机分隔符表示已知的工具路径。 */
  readonly classic?: boolean
}

export interface BundleRedactor {
  text(value: string, limit?: number): string
  /** 整个对象过一遍：键名像密钥的值整个拿掉，其余字符串逐个过 text。普通单词的键名是代码写死的，原样留着。 */
  value(value: unknown): unknown
  /** 仅固定格式的成品可分开提供全部动态字段，防止协议字样和本机名相撞。 */
  isClean(value: string, fields?: readonly unknown[]): boolean
}

const redacted = '[REDACTED]'
// 一条日志没有这么长。再长的只留前面：几兆的内容要处理好几秒，这段时间软件是卡住的。
const maximumValue = 200_000
const userLabel = '[USER]'

export class ReportPrivacyError extends Error {
  constructor() {
    super('内容没有通过隐私检查，请重新生成')
  }
}

/** 整份报告有自己的大小预算，不适用单条日志的截断上限。 */
export function redactReportText(redactor: BundleRedactor, value: string): string {
  const result = redactor.text(value, Number.POSITIVE_INFINITY)
  if (!redactor.isClean(result)) throw new ReportPrivacyError()
  return result
}

/** Only for a record built here with literal keys. Unknown objects, including
 * nested log details, must still go through value() with their keys intact. */
export function redactReportFields(redactor: BundleRedactor, record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([name, value]) => [
    name, isSensitiveField(name, value) ? redacted : redactor.value(value),
  ]))
}

const localAddress = /(?<![\w.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|169\.254)\.\d{1,3}\.\d{1,3}(?![\w.])/g
const localAddressV6 = /(?<![\w:])(?:f[cd][a-f\d]{2}|fe[89ab][a-f\d]):[a-f\d:]*:[a-f\d:]+(?:%[\w.-]+)?/gi
const certificateSection = /(收到的证书 \d+: )[^\r\n]*?(?=，Node 校验 |[\r\n]|$)/g

export function redactReportNetwork(value: string): string {
  return value.replace(localAddress, '[IP]').replace(localAddressV6, '[IP]').replace(certificateSection, '$1[REDACTED]')
}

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
    .replace(/(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>?#]+)[?#][^\s"'<>，。；）]*/gi, '$1?[REDACTED]')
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
const personalFolder = /([\\/]{1,4}(?:Users|Documents and Settings|home|Volumes|media)[\\/]{1,4})(?:\[USER\](?=[\\/])|(?:(?!\s+(?:[A-Za-z]:[\\/]|[\\/]))[^\\/:*?"<>|\r\n,;，。；）)\]}]){1,255})/gi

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

function fileLabel(name: string, classic = false): string {
  if (!name) return ''
  if (name === '[文件') return '/[文件'
  if (classic && /^(?:tool|custom-node(?:\.exe)?)$/i.test(name)) return '/' + name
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

// 占位符里也有 HOME、USER 这样的常见登录名，系统生成的 ISO 时间和日志编号也可能恰好包含纯数字登录名。
const reservedText = /(?:\[(?:CODEX_HOME|USER|ABSOLUTE_PATH|REDACTED|REDACTED_EMAIL|TRUNCATED|MEDIA|IP)\]|%USERPROFILE%|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z(?::\d+:\d+)?)/g
const nextLabel = /(?<=\s)(?=(?:~|%USERPROFILE%|\[CODEX_HOME\])[\\/])/gi
const remainingDrivePath = /(?<![a-z0-9\\])[a-z]:[\\/]{1,4}[^\\/:\s"'<>()[\]{}]/i

// 在 JSON 解开以后看，否则日志里的“盘符加冒号”和下一行之间的换行转义也像路径。
function isSafeReportField(text: string): boolean {
  return !remainingDrivePath.test(restoreSeparators(text)) && redactParameters(text) === text
}

// Keep dynamic property names as well as string values. A typed counter or
// boolean is not a login name, even inside a nested log detail. The complete
// serialized output is still checked separately for credentials and paths.
function identityFields(field: unknown): unknown {
  if (typeof field === 'string') return field
  if (Array.isArray(field)) return field.map(identityFields)
  if (!field || typeof field !== 'object') return ''
  return Object.entries(field).map(([key, value]) => [key, identityFields(value)])
}

export function createBundleRedactor(context: BundleRedactionContext): BundleRedactor {
  const secrets = [...new Set(context.secrets.map((entry) => entry.trim()).filter((entry) => entry.length >= 3))]
  const homeName = context.userHome.split(/[\\/]+/).filter(Boolean).at(-1) ?? ''
  const names = [...new Set([homeName, ...context.identityNames])]
  const patterns = identityPatterns(names)
  const homes = [[context.codexHome, '[CODEX_HOME]'], [context.userHome, '~']].flatMap(([directory, label]) => {
    const source = homeSource(directory)
    return source ? [{ label, pattern: new RegExp(source, 'giu'), neighbour: neighbourPattern(source) }] : []
  })
  const secretForms = [...new Set(secrets.flatMap((entry) => [entry, encodeURIComponent(entry)]))]
    .sort((left, right) => right.length - left.length)

  const otherPackage = context.packageSite && otherPackagePattern(context.packageSite)
  const otherRoute = context.packageSite && (context.packageSite === 'xm' ? 'solov-api' : 'solov')

  function otherPackagePattern(site: PackageSite): RegExp {
    function maskedAddress(raw: string): string {
      return escapeRegExp(hideNames(hideKnownSecrets(raw)))
    }

    // 只跳过第三方网址。两站的更新目录和客服标识由路径区分，主机名被遮过也要查。
    const hosts = ['solov.cc', 'shenfengwl.fun', 'work.weixin.qq.com']
    const reserved = [...new Set(hosts.flatMap((host) => [escapeRegExp(host), maskedAddress(host)]))].join('|')
    const subdomain = String.raw`(?:${hostLabel.source}\.)`
    const unrelatedHost = String.raw`https?://(?:\[REDACTED\]@)?(?!${subdomain}*(?:${reserved})(?=[:/]))(?:${subdomain}+[\w-]+|\[IP\])(?::\d{1,5})?/`

    const alternate = site === 'xm' ? 'api' : 'xm'
    const download = new URL(appReleaseDownloadUrlFor(alternate))
    const offline = new URL(claudeDesktopOfflinePackagesUrlFor(alternate))
    // 裸地址保留章节名，已知值可能连同 # 一起被换掉。先认经过相同脱敏的完整指引，再认共用的页面。
    const sections = [download, offline].map((url) => maskedAddress(url.host + url.pathname + url.hash)).join('|')
    const page = maskedAddress(download.host + download.pathname)
    const link = String.raw`(?<![\w./-])(?:https?://)?(?:(?:${sections})(?![\w-])|${page}(?![\w./-])(?:\?\[REDACTED\]|#[\w-]+)?)`
    return new RegExp(String.raw`(${unrelatedHost}${unrelatedPath.source})|${link}|${otherPackageReferences[site]}`, 'giu')
  }

  function hideOtherPackage(value: string): string {
    if (!otherPackage) return value
    return value.replace(otherPackage, (_match, unrelated: string | undefined) => unrelated ?? redacted)
  }

  function hideKnownSecrets(value: string): string {
    return secretForms.reduce((rest, secret) => rest.replaceAll(secret, redacted), value)
  }

  function mentions(value: string): boolean {
    if (hideOtherPackage(value) !== value) return true
    const personal = value.replace(reservedText, ' ')
    return homes.some(({ pattern }) => value.search(pattern) !== -1) || patterns.some((pattern) => personal.search(pattern) !== -1)
  }

  function absoluteLabel(_match: RegExpExecArray, name: string): string {
    return '[ABSOLUTE_PATH]' + fileLabel(name, context.classic)
  }

  function labelled(match: RegExpExecArray, name: string): string {
    // 经典的工作目录占位名和日志探针名用来核对本机的工具位置。
    if (context.classic && /^(?:~[\\/]project|\[CODEX_HOME\][\\/]logs[\\/]probe\.txt)$/i.test(match[0])) return match[0]
    return labelledPathLabel(match, name)
  }

  function protect(value: string): string {
    return redactWrappedSecrets(value, {
      redactPlain: (plain) => redactPlainSecrets(hideKnownSecrets(plain)),
      closeMaskedFields: true,
      hideAllPacked: true,
      mentions,
    })
  }

  function hideNames(value: string): string {
    if (!patterns.some((pattern) => value.search(pattern) !== -1)) return value
    return value.split(new RegExp('(' + reservedText.source + ')', 'g'))
      .map((part, index) => index % 2 ? part : patterns.reduce((shown, pattern) => shown.replace(pattern, userLabel), part)).join('')
  }

  function text(value: string, limit = maximumValue): string {
    value = redactTruncatedSuffix(value, secretForms)
    // 先在有界输入上认完跨越显示上限的字段，再决定展示多少字。
    const source = value.slice(0, limit + Math.max(4096, secretForms[0]?.length ?? 0))
    let result = protect(source.replace(embeddedMedia, '[MEDIA]'))
    if (/%[0-9a-f]{2}/i.test(result)) {
      const decoded = decodePercent(result)
      if (mentions(decoded)) result = protect(decoded)
    }
    result = restoreSeparators(result)
    for (const { label, pattern, neighbour } of homes) {
      result = replacePaths(result, neighbour, (match, name) => /[\\/]/.test(match[1]) ? absoluteLabel(match, name) : '[ABSOLUTE_PATH]')
      result = result.replace(pattern, label)
    }
    result = result.replace(personalFolder, '$1' + userLabel)
    for (const pattern of [windowsPath, posixPath, otherPosixPath]) result = replacePaths(result, pattern, absoluteLabel)
    result = result.split(nextLabel).map((piece) => replacePaths(piece, labelledPath, labelled)).join('')
    result = redactReportNetwork(redactSecretPatterns(hideKnownSecrets(result)))
    result = result.replace(signedUrlParameter, '$1' + redacted)
    for (const shape of botCredentialShapes) result = result.replace(shape, redacted)
    result = hideNames(result)
    result = maskEmailAddresses(result.replace(gluedLabel, userLabel))
    // 路径换成记号之后，左右两段可能连成新的参数或编码片段。
    // 最后这一遍可能把转义还原，名字又认得出来，所以再认一次名字。
    if (result !== source) result = hideNames(protect(result))
    // 提前替换域名会让邮箱失去可识别的后缀，反而留下完整的用户名。
    result = hideOtherPackage(result)
    return result.length > limit || source.length < value.length ? cutAtBreak(result, limit) + ' [TRUNCATED]' : result
  }

  /** 藏完还过不了检查的，整段不写。只藏这一段，不能让它连累整份报告做不出来。 */
  function checkedText(input: string): string {
    const shown = text(input)
    return shown === redacted || isClean(JSON.stringify(shown)) ? shown : redacted
  }

  function redactValue(input: unknown, ancestors: Set<object>): unknown {
    if (typeof input === 'string') return checkedText(input)
    if (typeof input === 'number') return Number.isFinite(input) ? input : null
    if (typeof input === 'boolean' || input === null) return input
    if (typeof input !== 'object') return null
    if (ArrayBuffer.isView(input) || input instanceof ArrayBuffer) return redacted
    if (ancestors.size >= 8 || ancestors.has(input)) return '[TRUNCATED]'
    ancestors.add(input)
    try {
      if (Array.isArray(input)) {
        const privateArgs = new Set(credentialArgumentValues(input.map((arg) => typeof arg === 'string' ? arg : '')))
        return input.map((entry) => privateArgs.has(entry) ? redacted : redactValue(entry, ancestors))
      }
      // 旧版启动日志同时记录两站的偏好和实际线路。只遮键名仍会多显示一条线路。
      return Object.fromEntries(Object.entries(input).filter(([key]) => key !== otherRoute).map(([key, entry]) => [
        text(key),
        isSensitiveField(key, entry) ? redacted : redactValue(entry, ancestors),
      ]))
    } finally {
      ancestors.delete(input)
    }
  }

  function isClean(value: string, fields?: readonly unknown[]): boolean {
    // A local name like "status" must not invalidate the schema. Only the
    // identity check is scoped to data supplied by the formatter. Credentials,
    // paths, network data and encoded content still cover the whole output.
    if (fields && !isClean(JSON.stringify(identityFields(fields)))) return false
    if (!isSecretFree(value, isSafeReportField) || gluedLabelLeft.test(value) || redactReportNetwork(value) !== value) return false
    // JSON 会再包一层转义。逐层检查而不把解开的内容写回成品。
    const unescaped = value.replaceAll('\\\\', '\\')
    const forms = new Set([value, unescaped, restoreSeparators(unescaped), decodePercent(unescaped)])
    let current = value
    for (let index = 0; index < 4; index += 1) {
      const decoded = unescapeOnce(current)
      if (decoded === current) break
      forms.add(decoded)
      current = decoded
    }
    for (const form of forms) {
      if (fields && hideOtherPackage(form) !== form) return false
      if (secretForms.some((secret) => form.includes(secret)) || form.search(posixPath) !== -1) return false
      if (fields ? homes.some(({ pattern }) => form.search(pattern) !== -1) : mentions(form)) return false
    }
    return redactWrappedSecrets(value, { redactPlain: hideKnownSecrets, mentions, hideAllPacked: true }) === value
  }

  return { text, value: (input) => redactValue(input, new Set()), isClean }
}
