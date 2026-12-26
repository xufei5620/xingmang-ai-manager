import { redactDiagnosticText } from '../diagnostics-redaction'
import { maskEmailAddresses } from '../redaction-patterns'

// 诊断包、运行日志页、联系客服那份报告共用的一道。先走全仓那张密钥样式表和目录替换
// （redaction-patterns.ts、diagnostics-redaction.ts），再补只有这里才要管的几样：
// 别人目录下的绝对路径、单独出现的本机用户名和电脑名、对象存储签名、机器人凭据。

export const bundleRedactorVersion = 1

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
const userLabel = '[USER]'

// 对象存储的临时签名（COS 的 q-*、S3 / R2 的 X-Amz-*）。整段网址的查询参数前面已经整个拿掉，
// 这里管的是单独打印出来的参数。
const signedUrlParameter = /\b((?:q-(?:sign-[a-z-]+|signature|ak|key-time|header-list|url-param-list)|x-amz-[a-z-]+|x-cos-security-token|OSSAccessKeyId|Signature)=)[^&\s"'<>]+/gi

// 飞书的 app id 和按前缀认的 tenant / user access token。app_secret、tenant_access_token、bot_token
// 这类带名字的由公用表的字段规则管。
const botCredentialShapes = [/\bcli_[a-f0-9]{12,}\b/gi, /\b[tu]-[A-Za-z0-9._-]{24,}(?![A-Za-z0-9_-])/g]

const embeddedMedia = /\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,[A-Za-z0-9+/=%_-]*/gi

// 目录名里可以有空格，所以“某一段后面还跟着分隔符”就算目录；最后一段到空白为止。
// 分隔符连写（JSON 里转义过的 `\\`）算一个。每一段都不含分隔符，读一遍就完，不会反复回头。
const windowsPath = /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]{1,4}|\\{2,4}(?=[^\\/\s]))(?:[^\\/:*?"<>|\r\n]{1,255}[\\/]{1,4}){0,64}[^\\/:*?"'<>|\r\n\s,;)\]}，。；）]{0,255}/g
const posixPath = /(?<![A-Za-z0-9._~\]/-])\/(?:Users|home|root|Volumes|private|var|tmp|opt|mnt|media|Library|Applications)(?:\/{1,2}[^/:*?"<>|\r\n]{1,255}(?=\/))*\/{1,2}[^/:*?"'<>|\r\n\s,;)\]}，。；）]{0,255}/g

const secretKeyName = /(?:api[_-]?key|secret|token|password|passwd|cookie|credential|authorization|private[_-]?key)s?$/i

const plainKeyName = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function basenameLabel(value: string): string {
  const basename = value.split(/[\\/]+/).at(-1) ?? ''
  return basename ? `[ABSOLUTE_PATH]/${basename}` : '[ABSOLUTE_PATH]'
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
function homePattern(userHome: string): RegExp | null {
  const segments = userHome.split(/[\\/]+/).filter(Boolean)
  if (userHome.length <= 3 || segments.length === 0) return null
  const lead = /^[\\/]/.test(userHome) ? '[\\\\/]{1,4}' : ''
  return new RegExp(lead + segments.map(escapeRegExp).join('[\\\\/]{1,4}'), 'giu')
}

export function createBundleRedactor(context: BundleRedactionContext): BundleRedactor {
  const secrets = [...new Set(context.secrets.map((entry) => entry.trim()).filter((entry) => entry.length >= 6))]
  const homeName = context.userHome.split(/[\\/]+/).filter(Boolean).at(-1) ?? ''
  const names = [...new Set([homeName, ...context.identityNames])]
  const patterns = identityPatterns(names)
  const home = homePattern(context.userHome)

  function text(value: string): string {
    let result = value.replace(embeddedMedia, '[MEDIA]')
    result = redactDiagnosticText(result, {
      userHome: context.userHome,
      codexHome: context.codexHome,
      sensitiveValues: secrets.flatMap((entry) => [entry, encodeURIComponent(entry)]),
    })
    if (home) result = result.replace(home, '~')
    result = result.replace(signedUrlParameter, `$1${redacted}`)
    for (const shape of botCredentialShapes) result = result.replace(shape, redacted)
    result = result.replace(windowsPath, basenameLabel).replace(posixPath, basenameLabel)
    for (const pattern of patterns) result = result.replace(pattern, userLabel)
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
    const forms = [value, value.replaceAll('\\\\', '\\')]
    return forms.every((form) => (
      !secrets.some((secret) => form.includes(secret)) && !(home && form.search(home) !== -1)
    ))
  }

  return { text, value: (input) => redactValue(input, 0), isClean }
}
