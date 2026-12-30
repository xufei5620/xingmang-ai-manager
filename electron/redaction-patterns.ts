// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

// The one table of secret shapes that every log, diagnostics, crash and
// feedback redactor applies. It must stay free of imports: startup-log and
// crash-report redact while recording a failure of some other module, so the
// table cannot drag in anything that could itself be what failed.

const REDACTED = '[REDACTED]'

// Word characters plus `-`, the alphabet every relay/vendor key below uses. A
// trailing `\b` would stop short of a key ending in `-` and leak its tail.
const KEY_TAIL = '(?![A-Za-z0-9_-])'

// URL userinfo that carries a password, on any scheme. The scheme always runs
// to the end of its run of scheme characters (none of them is the `:` of
// `://`), so a match starts where that run starts and reads it once. A `\b` in
// front let every letter after a `-`, `.` or `+` start a match and read the
// rest of the run again, which is quadratic in a long base64url or kebab-case
// run. The lookahead keeps what that rule reached: a run counts only if a
// letter opens it at a word boundary or follows a `-`, `.` or `+` in it, where
// `\b[a-z]` could start; the part in front of that letter is kept in `$1`.
const URL_USERINFO_WITH_PASSWORD = /(?<![a-z0-9+.-])(?=\b[a-z]|[a-z0-9+.-]*?[+.-][a-z])([a-z0-9+.-]+:\/\/)[^\s/?#@:]*:[^\s/?#@]*@/gi

// A proxy, websocket or database may use the username slot alone for the
// credential. Keep SSH's ordinary git@host spelling when there is no password.
const URL_USERINFO = /\b((?:https?|wss?|socks(?:4a?|5h?)?|ftps?|sftp|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|imaps?|smtps?):\/\/)[^\s/?#@"'<>]+@/gi

// Package registries, Slack, Hugging Face, Stripe, Google OAuth, Feishu and
// Telegram. Keep the length floors: package names also start with npm_ or hf_.
const SERVICE_TOKEN = /\b(?:npm_|hf_|xox[baprs]-|[sr]k_(?:test|live)_)[A-Za-z0-9_-]{20,}|\b(?:ya29\.|1\/\/)[A-Za-z0-9._~-]{20,}|\bcli_[a-fA-F0-9]{12,}\b|\b[tu]-[A-Za-z0-9._-]{24,}/g
const BOT_TOKEN = /(?:(?<=\bbot)|\b)\d{6,12}:[A-Za-z0-9_-]{30,}/g

// A JWT is three base64url segments. The first is a JSON header, and `{"`
// followed by a letter always encodes to `eyJ`; the header has to name its
// `alg`, so even `{"alg":"none"}` runs past the floor of ten after `eyJ`.
// The lookbehind lets a match start only where a token can start: a long
// base64url run with `-eyJ` all through it (a blob in a log detail) is then
// scanned once, not once per occurrence.
const JSON_WEB_TOKEN = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g

// Cloud access key IDs: AWS long-term `AKIA` and temporary `ASIA` (always 20
// characters), Alibaba Cloud `LTAI`, Tencent Cloud `AKID` (36 characters). The
// secret that goes with each is printed under a name (`aws_secret_access_key`,
// `AccessKeySecret`) and is the field rules' job; the ID is what Codex reads out
// of `~/.aws/credentials` or a `.env` as `aws_access_key_id = AKIA…`, a name
// those rules rightly leave alone.
const CLOUD_ACCESS_KEY_ID = /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|LTAI[A-Za-z0-9]{12,20}|AKID[A-Za-z0-9]{32})\b/g

// `RSA`, `EC`, `OPENSSH`, `ENCRYPTED`, and PGP's `PRIVATE KEY BLOCK`.
const PRIVATE_KEY_BEGIN = /-----BEGIN ((?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?)-----/g

/**
 * Hides the body of every PEM private key block. The END line has to carry the
 * same label as the BEGIN line, so two blocks in one text are hidden one by one
 * rather than everything between the first and the last. A BEGIN line with no
 * END line of its own label after it means the text was cut off inside the key,
 * so everything from there on is key material, including any other block's END
 * line further down. One forward scan: a regex that searched for the END line
 * from every BEGIN line again would reread the rest of the text once per BEGIN
 * line, and a log that quotes a key file a few hundred times is not rare.
 */
function redactPrivateKeyBlocks(value: string, replacement: string): string {
  let output = ''
  let cursor = 0
  for (const begin of value.matchAll(PRIVATE_KEY_BEGIN)) {
    // A BEGIN line inside a body that is already hidden.
    if (begin.index < cursor) continue
    const bodyStart = begin.index + begin[0].length
    output += `${value.slice(cursor, bodyStart)}\n${replacement}`
    const end = `-----END ${begin[1]}-----`
    const endIndex = value.indexOf(end, bodyStart)
    if (endIndex === -1) return output
    output += `\n${end}`
    cursor = endIndex + end.length
  }
  return cursor === 0 ? value : output + value.slice(cursor)
}

/**
 * Values recognised by their own shape, wherever they appear:
 * - `Bearer …` authorization values
 * - `sk-…` relay / OpenAI / Anthropic keys
 * - `AIza…` Google (Gemini) API keys, always 39 characters
 * - `xai-…` Grok keys; the 20-character floor keeps the npm package name
 *   `@xai-official/grok` in install logs readable
 * - `ghp_…` / `github_pat_…` / `glpat-…` GitHub and GitLab access tokens
 * - URL userinfo: private Git sources are pasted as
 *   `https://user:token@host/repo` (#537). Any userinfo on an authenticated
 *   service above is a credential. Other schemes only lose it alongside a password.
 * - PEM private key blocks (`-----BEGIN … PRIVATE KEY-----` through the
 *   matching END line, or to the end of the text when the END line was cut
 *   off): Codex reads `~/.ssh` or a `.pem` on request and its answer goes to
 *   the phone (YK-4). The BEGIN/END lines stay so the reader knows what it was.
 * - JWTs (`eyJ…` header, payload, signature): a website login token, read out
 *   of a browser profile or a CLI's cache on request, is a login wherever it is
 *   printed (#1407 P2-4).
 * - Cloud access key IDs (`AKIA…`, `ASIA…`, `LTAI…`, `AKID…`), for the same
 *   reason.
 *
 * Each value becomes `replacement`, `[REDACTED]` unless the caller names its
 * own wording: chat history hides the same shapes under the text its readers
 * already know. The text is inserted as written, `$` included.
 */
export function redactSecretShapes(value: string, replacement = REDACTED): string {
  // A string passed to `replace` reads `$1`, `$&` and `$$` as patterns, so a
  // caller's `$` is doubled to come out as a single `$`.
  const text = replacement.replaceAll('$', '$$$$')
  return redactPrivateKeyBlocks(value, replacement)
    .replace(URL_USERINFO, `$1${text}@`)
    .replace(URL_USERINFO_WITH_PASSWORD, `$1${text}@`)
    .replace(new RegExp(`\\bgh[pousr]_[A-Za-z0-9]{20,}${KEY_TAIL}`, 'g'), text)
    .replace(new RegExp(`\\bgithub_pat_[A-Za-z0-9_]{20,}${KEY_TAIL}`, 'g'), text)
    .replace(new RegExp(`\\bglpat-[A-Za-z0-9_-]{20,}${KEY_TAIL}`, 'g'), text)
    .replace(JSON_WEB_TOKEN, text)
    .replace(CLOUD_ACCESS_KEY_ID, text)
    .replace(SERVICE_TOKEN, text)
    .replace(BOT_TOKEN, text)
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, `$1${text}`)
    .replace(new RegExp(`\\bsk-[A-Za-z0-9_-]{6,}${KEY_TAIL}`, 'gi'), text)
    .replace(new RegExp(`\\bAIza[A-Za-z0-9_-]{35,}${KEY_TAIL}`, 'g'), text)
    .replace(new RegExp(`\\bxai-[A-Za-z0-9_-]{20,}${KEY_TAIL}`, 'gi'), text)
}

// A command-line flag that carries a credential: the name ends in one of these
// words (`--token`, `--api-key`, `--github-token`, `-key`, `--client-secret`,
// `--auth`). Anchoring on the end keeps `--password-store` and
// `--bearer-token-env-var`, whose values are not secrets, readable. Each
// segment of the name ends at its own separator, so a long flag name cannot
// make the match backtrack badly.
const CREDENTIAL_FLAG = '--?(?:[A-Za-z0-9]+[_-])*(?:(?:api|access|private|signing)?key|(?:api|bearer|access|refresh|id|auth)?token|(?:api|client)?secret|password|passwd|passphrase|pwd|auth(?:orization|[_-]?code)?|bearer|cookies?|credentials?|otp|totp|code[_-]?verifier)'
const CREDENTIAL_FLAG_ARGUMENT = new RegExp(`^${CREDENTIAL_FLAG}$`, 'i')
const CREDENTIAL_FLAG_ASSIGNMENT = new RegExp(`^${CREDENTIAL_FLAG}[:=]([\\s\\S]+)$`, 'i')
const CREDENTIAL_FLAG_IN_JSON = new RegExp(`("${CREDENTIAL_FLAG}"\\s*,\\s*")(?!-)(?:[^"\\\\]|\\\\.)*"`, 'gi')
const CREDENTIAL_FLAG_IN_TEXT = new RegExp(
  `((?:^|[\\s"'])${CREDENTIAL_FLAG}(?:[:=]|\\s+(?!-)))(?:"[^"]*"|'[^']*'|[^\\s"']+)`,
  'gi',
)

// The names a value is recognised by (the crash reporter builds its own rule
// from this list, with a wider value alphabet). None is anchored at the start of the
// name, so `flow_token`, `MY_APP_SECRET` and `x-api-key` all match. A name that
// ends in `key` needs at least one segment in front of it
// (`AWS_SECRET_ACCESS_KEY`, `PRIVATE_KEY`, `ssh-key`, as `.env` files spell
// them): a bare `key=` names an installation queue entry in the runtime log and
// has to stay readable, and `keyboard`, `max_tokens`, `password_hash_rounds`
// never end on the word. The lookbehind lets that alternative start only where
// a name starts: without it a long run of letters (a base64 blob, an 8 KB
// filler value in a log detail) is rescanned from every position in it, which
// is quadratic and timed out the runtime log's oversized-detail test.
const KEY_NAME = /(?:api|access|private|signing|secret|auth|bot|webhook|ssh)[_ -]?key(?:[_-]?(?:id|value))?|(?<![a-z0-9_-])(?!has[_-])(?:[a-z0-9]+[_-])+key/.source
const LOGIN_NAME = /authorization|(?:token|secret|password|cookie|credential)(?:[_-]?value)?|passwd|passphrase|cookies|credentials|bearer|(?<![a-z0-9])(?:auth|pwd|totp|otp)/.source
const PROOF_NAME = /(?:auth(?:orization)?|verification|recovery|login)[_-]?code|session[_-]?id|code[_-]?verifier|security[_-]?proof|signature|授权码|验证码|密码|密钥|令牌/.source
const NOT_PRESENCE_FLAG = /(?<!has(?:[_-]?(?:api|access|refresh|auth|private|client))?[_-]?)/.source
const FIELD_NAME = `${NOT_PRESENCE_FLAG}(?:${KEY_NAME}|${LOGIN_NAME}|${PROOF_NAME})`
const PRESENCE_NAME = /has[_-]?(?:(?:api|access|refresh|auth|private|client)[_-]?)?(?:key|token|secret|password|credentials?|cookies?)/.source
const PRESENCE_FIELD = new RegExp(PRESENCE_NAME + '$', 'i')
export const SECRET_FIELD_NAME = `(?:${FIELD_NAME}|${PRESENCE_NAME}(?!["']?\\s*[:=：]\\s*(?:true|false)\\b))`
const SENSITIVE_FIELD = new RegExp(`(?:^keys?|^(?:api|secret|private|access)[_-]?keys|^(?:(?:access|auth|refresh|id|api)[_-]?)?tokens|^secrets|${FIELD_NAME})$`, 'i')

/** Structured `key` holds credentials. In prose, `install.queued key=codex` is a queue entry. */
export function isSensitiveFieldName(name: string): boolean {
  const normalized = name.normalize('NFKC').trim().replace(/\p{Cf}/gu, '').replace(/[\s.]+/g, '_')
  return SENSITIVE_FIELD.test(normalized)
}

// Only the literal plural field can be a usage counter. Never infer that
// "token", "accessTokens" or a nested credential is public from its type.
function isTokenCount(value: unknown, depth = 0): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return /^\d+$/.test(value)
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth >= 8) return false
  const entries = Object.entries(value)
  return entries.length > 0 && entries.every(([key, count]) =>
    !isSensitiveFieldName(key) && !PRESENCE_FIELD.test(key) && isTokenCount(count, depth + 1))
}

export function isSensitiveField(name: string, value: unknown): boolean {
  if (/^tokens$/i.test(name) && isTokenCount(value)) return false
  return isSensitiveFieldName(name) || (typeof value !== 'boolean' && PRESENCE_FIELD.test(name))
}

const QUOTED_FIELD_NAME = `(?:${SECRET_FIELD_NAME}|(?<=["'])(?:keys?|(?:(?:access|auth|refresh|id|api)[_-]?)?tokens))`
const DOUBLE_QUOTED_SECRET_FIELD = new RegExp(`(${QUOTED_FIELD_NAME}"\\s*[:=：]\\s*)"[^"]*"`, 'gi')
const SINGLE_QUOTED_SECRET_FIELD = new RegExp(`(${QUOTED_FIELD_NAME}'\\s*[:=：]\\s*)'[^']*'`, 'gi')
// Only spare a quote when it closes a JSON string. In mixed shell output a
// quote can sit *inside* an unquoted credential, including an escaped tail.
const SECRET_FIELD = new RegExp(`(${SECRET_FIELD_NAME}\\s*[:=：]\\s*)(?:"[^"]*"|'[^']*'|\\[REDACTED\\](?=[&#"'])|(?:[^\\s,;"'，；]|["'](?![}\\]]|,\\s*["']))+)`, 'gi')
const STRUCTURED_FIELD = new RegExp(`(${QUOTED_FIELD_NAME}["']\\s*[:=：]\\s*)(-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?|true\\b|false\\b|[\\[{])`, 'gi')

// A localized control name can be the subject of a fault description.
// Only recognize complete phrases from a closed vocabulary. Arbitrary
// Chinese text, quoted values, numeric suffixes and assignments stay private.
const controlFailure = /^(?:按钮|页面|邮箱)?(?:(?:点击|点了|按了|点|按|输入|填写|发送|重置|修改|获取|更新|重试)(?:发送|获取|复制|保存|确认|重试|重置|登录)?(?:验证码|按钮)?(?:后|以后|之后)?)?(?:界面|页面)?(?:一直|还是|总是|完全|仍然|始终|都|就|也)?(?:卡住了?|没有反应|没反应|无反应|没响应|没有响应|(?:收不到|没收到|没有收到)(?:邮件|验证码)?|无法登录|登录失败|无法复制|复制失败|打不开|点不动|一直转圈|在转圈|不生效|无法保存|保存失败|发送失败|提示错误)$/
const controlFollowUp = /^(?:(?:等了(?:好久|很久|一会儿|(?:好?几|半个|一两?|十几)(?:分钟|小时))|重试了几次)(?:也|还是|仍然|都)?(?:没收到|没有收到|收不到|没反应|没有反应|不行|没用)(?:验证码|邮件)?|请(?:帮忙|帮我)(?:看一下|看看|处理一下))$/
// Keep the full label and sentence paired. In particular, a bare 密钥
// field must not inherit all the failure phrases of the API Key control.
const namedControlFailure = /^(?:API Key[:：][ \t]*无法新建|验证码：[ \t]*提示已过期|密钥：[ \t]*额度用完了)[。！？]?$/i
// The email is masked separately. Recognize both passes so that the
// literal 账号 label survives the final check of the assembled message.
const followingEmail = /^[ \t]+(?:[\w.%+-]+|[\w.%+-]\*{3})@(?:[\w-]+\.)+[a-z]{2,}(?=$|[\s,;，。！？；])/i

// Never exempt an entire field just because it starts like a support
// request. Keep only complete, recognized sentences up to the first
// unknown one. Leave that remainder masked even on subsequent passes.
function controlDescription(value: string): string | undefined {
  let kept = 0
  for (const sentence of value.split(/(?<=[。！？])/)) {
    const text = sentence.replace(/[。！？]$/, '')
    if (!controlFailure.test(text) && !(kept && controlFollowUp.test(text))) break
    kept += sentence.length
  }
  if (!kept) return undefined
  return kept === value.length ? value : value.slice(0, kept) + REDACTED
}

// An OTP can be a number and credentials can be a whole object/array. Walk
// nested values once, respecting quotes and escapes. Serialising the whole
// input would discard formatting and cannot handle JSON embedded in a log.
function redactStructuredFields(value: string): string {
  if (!/["']\s*[:=：]\s*[-\dtf[{]/i.test(value)) return value
  let output = ''
  let copied = 0
  STRUCTURED_FIELD.lastIndex = 0
  for (let field = STRUCTURED_FIELD.exec(value); field; field = STRUCTURED_FIELD.exec(value)) {
    const start = field.index + field[1].length
    let end = STRUCTURED_FIELD.lastIndex
    if (field[2] === '[' || field[2] === '{') {
      if (value.startsWith(REDACTED, start) || value.startsWith('[已隐去]', start)) continue
      let quote = ''
      let depth = 1
      while (end < value.length && depth > 0) {
        const ch = value[end++]
        if (quote) {
          if (ch === '\\') end++
          else if (ch === quote) quote = ''
        } else if (ch === '"' || ch === "'") quote = ch
        else if (ch === '[' || ch === '{') depth++
        else if (ch === ']' || ch === '}') depth--
      }
    }
    if (/^tokens["']/i.test(field[1])) {
      STRUCTURED_FIELD.lastIndex = end
      try {
        if (isTokenCount(JSON.parse(value.slice(start, end)))) continue
      } catch {
        // A truncated object cannot prove that every value is a counter.
      }
    }
    output += value.slice(copied, start) + `"${REDACTED}"`
    copied = end
    STRUCTURED_FIELD.lastIndex = end
  }
  return copied ? output + value.slice(copied) : value
}

// A quoted value printed the way JSON, JavaScript, Python and the shells
// print one carries a quote of its own as `\"`. The field rules read a value
// only to its first quote, so they stopped at that one, and the rest of the
// value stayed in the log: `{"password":"abc\"defghij"}` kept `defghij"`.
//
// The rules are not changed to read past it. A backslash is not always an
// escape (a Windows path printed as is, `password="C:\x\" token="…"`), and a
// reading that runs on past a value's real end swallows the start of
// whatever rule would have matched in there, which can reach past the quote
// that reading stops at; every way of telling the two apart from inside one
// rule left some such text readable that the old rule hid. Instead each rule
// runs exactly as before, and a value it hid whose closing quote was escaped
// leaves a mark after it. Once every rule has run, the text from a mark up to
// the quote that closes the value is hidden too. That only ever hides more,
// and text with no backslash in it comes out exactly as before.
//
// The marks are Unicode noncharacters, which no printed text carries (one
// that does just loses it, and the text after it may be hidden). Rules that
// run after a mark see it where they saw nothing before, right after
// `[REDACTED]` or the quote closing it; none of them starts on it, and the
// ones whose match can run over it take it in rather than stop there.
const ESCAPED_DOUBLE_QUOTE_MARK = '\uFDD0'
const ESCAPED_SINGLE_QUOTE_MARK = '\uFDD1'
// The rest of the value runs to a quote that ends it: one followed by what
// ends a value (whitespace, `,`, `;`, a closing bracket, the end of the text).
// When there is none, the backslash was not an escape and nothing more is
// hidden. A scan stops at the next mark as well, so a text full of marks and
// no quotes is read once, not once per mark.
const REST_OF_DOUBLE_QUOTED_VALUE = /\uFDD0(?:[^"\\\uFDD0\uFDD1]|\\[^\uFDD0\uFDD1])*"(?=[\s,;)\]}]|$)/g
const REST_OF_SINGLE_QUOTED_VALUE = /\uFDD1(?:[^'\\\uFDD0\uFDD1]|\\[^\uFDD0\uFDD1])*'(?=[\s,;)\]}]|$)/g
// A credential flag's value gets marks of its own. The flag rule runs before
// every field rule, so its marks land inside the rest of a field value that
// is hidden later; with the same marks, that field's scan stopped at one and
// left its own rest readable. A field's scan reads over a flag's mark like
// any other character (it sits after `[REDACTED]`, never after a backslash),
// so it ends exactly where it did before the flag rule left marks. A flag's
// scan runs after the fields' ones and stops at any mark.
const ESCAPED_FLAG_DOUBLE_QUOTE_MARK = '\uFDD2'
const ESCAPED_FLAG_SINGLE_QUOTE_MARK = '\uFDD3'
const REST_OF_DOUBLE_QUOTED_FLAG_VALUE = /\uFDD2(?:[^"\\\uFDD0-\uFDD3]|\\[^\uFDD0-\uFDD3])*"(?=[\s,;)\]}]|$)/g
const REST_OF_SINGLE_QUOTED_FLAG_VALUE = /\uFDD3(?:[^'\\\uFDD0-\uFDD3]|\\[^\uFDD0-\uFDD3])*'(?=[\s,;)\]}]|$)/g

/**
 * The mark to leave after a value a field rule hid: none unless the value is
 * quoted and its closing quote is escaped, that is, an odd run of backslashes
 * stands in front of it.
 */
export function escapedQuoteMark(hiddenValue: string): string {
  const quote = hiddenValue[0]
  if (hiddenValue.length < 2 || (quote !== '"' && quote !== "'") || !hiddenValue.endsWith(quote)) return ''
  // Counted back from the closing quote: a regex for the trailing run starts
  // at every backslash of a long run and reads the rest of it each time.
  let runStart = hiddenValue.length - 1
  while (runStart > 1 && hiddenValue[runStart - 1] === '\\') runStart--
  if ((hiddenValue.length - 1 - runStart) % 2 === 0) return ''
  return quote === '"' ? ESCAPED_DOUBLE_QUOTE_MARK : ESCAPED_SINGLE_QUOTE_MARK
}

/** `escapedQuoteMark` for a value the credential flag rule hid. */
function escapedFlagQuoteMark(hiddenValue: string): string {
  const mark = escapedQuoteMark(hiddenValue)
  if (mark === ESCAPED_DOUBLE_QUOTE_MARK) return ESCAPED_FLAG_DOUBLE_QUOTE_MARK
  if (mark === ESCAPED_SINGLE_QUOTE_MARK) return ESCAPED_FLAG_SINGLE_QUOTE_MARK
  return ''
}

/**
 * The flag's mark a field rule keeps when it hides a flag's value over again.
 * `--token="abc\"d ef"` is a `token=` field too, and that field's unquoted
 * value starts with the flag's `[REDACTED]` and mark but stops at the space,
 * short of the quote that closes the flag's value.
 */
function flagMarkHiddenAgain(hiddenValue: string): string {
  const mark = hiddenValue.charAt(REDACTED.length)
  if (!hiddenValue.startsWith(REDACTED)) return ''
  return mark === ESCAPED_FLAG_DOUBLE_QUOTE_MARK || mark === ESCAPED_FLAG_SINGLE_QUOTE_MARK ? mark : ''
}

/**
 * Hides the rest of every value marked by `escapedQuoteMark` or
 * `escapedFlagQuoteMark`, then drops the marks. Runs after every other rule of
 * a redactor.
 */
export function hideRestOfEscapedQuotedValues(value: string): string {
  return value
    .replace(REST_OF_DOUBLE_QUOTED_VALUE, '')
    .replace(REST_OF_SINGLE_QUOTED_VALUE, '')
    .replace(REST_OF_DOUBLE_QUOTED_FLAG_VALUE, '')
    .replace(REST_OF_SINGLE_QUOTED_FLAG_VALUE, '')
    .replace(/[\uFDD0-\uFDD3]/g, '')
}

// `Cookie: a=b; c=d`. The first value runs to the end of its run of value
// characters (anything but whitespace, `,`, `;` and quotes), and `cookie=` is
// made of value characters itself, so in `cookie=cookie=cookie=…` every name
// after the first starts inside the value of the one before it, and each used
// to read the rest of the run again: quadratic. Its value ends where the first
// one's does, so it matches exactly when that one does, and that one is always
// tried first, since no match ends inside a run. The lookbehind skips such a
// name, reading back only as far as the nearest name in front of it. A name
// that ends its run (`cookie=` or `cookie` before a space) takes its value from
// the next run and is always tried.
const COOKIE_HEADER = /(?:(?=cookies?[:=][^\s,;"'])(?<!cookies?[:=][^\s,;"']*?)|(?=cookies?[:=]?(?![^\s,;"'])))(cookies?\s*[:=]\s*)[^\s,;"']+(?:;\s*[^\s,;"'=]+=[^\s,;"']*)+/gi

/**
 * Values recognised by the name in front of them. `api[_-]?key` also covers the
 * `x-api-key` and `x-goog-api-key` request headers, since the rule is not
 * anchored at the start of the name. `cookie` and `credential` are the two
 * names the crash reporter already hid while the runtime log and the feedback
 * export kept them (#1073): a session cookie is a login, whatever text it is
 * printed in.
 */
export function redactSecretFields(value: string): string {
  return hideRestOfEscapedQuotedValues(markSecretFields(value))
}

/** `redactSecretFields` with the marks of `escapedQuoteMark` and `escapedFlagQuoteMark` still in it. */
function markSecretFields(value: string): string {
  return redactStructuredFields(value)
    // MCP servers are commonly launched as `npx some-server --token <value>`.
    // The `name=value` rules below never see the space-separated spelling, and
    // a bare `--key=` is not one of their names, so a failed `mcp add` printed
    // the user's token straight into the runtime log and the feedback export.
    // A child that echoes its command line back escapes a quote inside a
    // quoted value (`--token "abc\"def"`), and the value read to its first
    // quote is marked like the field values below.
    .replace(CREDENTIAL_FLAG_IN_JSON, `$1${REDACTED}"`)
    .replace(CREDENTIAL_FLAG_IN_TEXT, (argument, flag: string) => `${flag}${REDACTED}${escapedFlagQuoteMark(argument.slice(flag.length))}`)
    // An Authorization value is `<scheme> <credentials>`. The unquoted rule
    // below stops at the space and would hide only the scheme word, leaving a
    // `Basic` credential (base64 of user:password) readable. A `Bearer` value
    // the shape rules already turned into `[REDACTED]` cannot match again.
    .replace(/(authorization\s*[:=]\s*)[A-Za-z][A-Za-z0-9-]*\s+[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`)
    // A Cookie header joins its pairs with `; `, where the unquoted rule below
    // stops, so `Cookie: session=…; refresh=…` would lose only its first pair.
    // Only `name=value` segments are taken, which leaves `Set-Cookie` flags such
    // as `HttpOnly` and the rest of a sentence readable.
    .replace(COOKIE_HEADER, `$1${REDACTED}`)
    // The quoted spellings need their own rules: in `{"access_token":"…"}` the
    // unquoted rule can never match, because `\s*` does not cross the quote
    // that closes the key name, so any CLI writing JSON to stderr leaked its
    // secrets verbatim into the runtime log and the feedback export. Redacting
    // between the existing quotes also keeps a JSON body parseable.
    .replace(DOUBLE_QUOTED_SECRET_FIELD, redactQuotedField)
    .replace(SINGLE_QUOTED_SECRET_FIELD, redactQuotedField)
    .replace(SECRET_FIELD, (field, name: string, index: number, line: string) => {
      const hiddenValue = field.slice(name.length)
      if (namedControlFailure.test(field)) return field
      const passwordControl = /^密码：[ \t]*$/.test(name) && /(?:忘记|找回|重置|修改)$/.test(line.slice(Math.max(0, index - 2), index))
      if (passwordControl && hiddenValue === '账号' && followingEmail.test(line.slice(index + field.length))) return field
      if ((passwordControl || /^(?:验证码|API Key)：[ \t]*$/i.test(name)) && !/["'\\]/.test(hiddenValue)) {
        const description = controlDescription(hiddenValue)
        if (description) return name + description
      }
      // 诊断说明里环境变量名后接的是完整的中文说明，真正的赋值仍按字段处理。
      if (/^[A-Z][A-Z0-9_]*_KEY：$/.test(name) && /^从[\u4e00-\u9fff]{1,16}打开(?:的工具|时)不受影响$/.test(hiddenValue)) return field
      return `${name}${REDACTED}${escapedQuoteMark(hiddenValue)}${flagMarkHiddenAgain(hiddenValue)}`
    })
}

function redactQuotedField(field: string, name: string): string {
  const value = field.slice(name.length)
  if (/^tokens["']/i.test(name) && isTokenCount(value.slice(1, -1))) return field
  return name + value[0] + REDACTED + value[0] + escapedQuoteMark(value)
}

/**
 * Credentials carried in a query string. Bare `key=` is included because the
 * Gemini REST API authenticates with `?key=AIza…`.
 */
export function redactSecretQueryParameters(value: string): string {
  return value.replace(/([?#&]([\w.-]+)=)(?:[^&#\s"'<>]|["'](?![}\]]|,\s*["']|$))+/g, (parameter, prefix: string, name: string) => {
    // OAuth and signed-link names are only unambiguous inside a URL. In
    // particular, a diagnostic's `code=EACCES` must remain visible.
    return isSensitiveFieldName(name) || /^(?:sig|sign|code|ticket|q-ak|sid|session|pass|pin)$/i.test(name)
      ? prefix + REDACTED : parameter
  })
}

/**
 * The values an argv hands to credential flags, in both the `--token=value`
 * and the `--token value` spelling. Text rules cannot pair a flag with the
 * value in the next argv element, because every element is redacted on its
 * own; command runners add these to their explicit sensitive values instead,
 * which also hides them wherever the child echoes them back on stdout/stderr.
 */
export function credentialArgumentValues(argv: readonly string[]): string[] {
  const values: string[] = []
  argv.forEach((argument, index) => {
    const assigned = CREDENTIAL_FLAG_ASSIGNMENT.exec(argument)
    if (assigned) values.push(assigned[1])
    const next = argv[index + 1]
    // A following flag means this one took no value (`--auth --verbose`).
    if (next !== undefined && !next.startsWith('-') && CREDENTIAL_FLAG_ARGUMENT.test(argument)) values.push(next)
  })
  return values
}

export function redactSecretPatterns(value: string): string {
  // Identify URL value boundaries before the general unquoted name=value
  // rule, which would otherwise consume the rest of the query as well.
  return hideRestOfEscapedQuotedValues(markSecretFields(redactSecretQueryParameters(redactSecretShapes(value))))
}

// Match the printed separators instead of decoding or normalising the whole
// line. Keep at least one domain dot and a non-numeric final label so npm
// pins like `@openai/codex@0.130.0-alpha.12` stay readable. Starting only at
// the beginning of a local part avoids repeatedly reading a long blob.
const EMAIL_AT = /@|＠|%(?:25){0,3}40|\\{1,8}u0040|&#(?:64|x40);|&commat;|\[at\]|\(at\)/i
const EMAIL_DOT = /\.|．|。|%(?:25){0,3}2e|\\{1,8}u002e|&#(?:46|x2e);|\[dot\]|\(dot\)/i
const EMAIL_LOCAL = /[\p{L}\p{N}\p{M}\p{Cf}._%+-]/u.source
const EMAIL_ADDRESS = new RegExp(
  `(?<!${EMAIL_LOCAL})(${EMAIL_LOCAL})${EMAIL_LOCAL}*[ \\t]{0,8}(?:${EMAIL_AT.source})[ \\t]{0,8}` +
  `((?:[\\p{L}\\p{N}-]+[ \\t]{0,8}(?:${EMAIL_DOT.source})[ \\t]{0,8})+(?:xn--[a-z0-9-]+|\\p{L}{2,}))(?![\\p{L}\\p{N}_-])`, 'giu',
)

// A dotted prerelease can end in letters just like a domain. Only the
// product release or an explicit npm scope establishes a package context.
// A bare name, a different domain suffix or an encoded separator must not.
export function isPublicPrereleasePin(value: string, index: number, address: string): boolean {
  const pin = /^([a-z0-9][a-z0-9._-]{0,127})@(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}-(?:alpha|beta|rc)\.(?:alpha|beta|rc|final)$/.exec(address)
  if (!pin) return false
  if (pin[1] === 'xingmang-ai-manager') return true
  return /(?:^|[\s"'(])@[a-z0-9][a-z0-9._-]{0,63}\/$/.test(value.slice(Math.max(0, index - 68), index))
}

/**
 * Half-hides email addresses: `alice@qq.com` becomes `a***@qq.com`. Support can
 * still match a feedback report to the customer by asking for the address,
 * while the report itself no longer carries it whole. Only the runtime log and
 * the feedback exports apply this; the crash reporter hides the whole address,
 * and nothing on screen is masked.
 */
export function maskEmailAddresses(value: string, replacement?: string): string {
  if (!EMAIL_AT.test(value)) return value
  return value.replace(EMAIL_ADDRESS, (address: string, first: string, domain: string, index: number) => {
    if (isPublicPrereleasePin(value, index, address)) return address
    // The ideographic stop is also a domain separator. Only disambiguate
    // mention-related prose. Keep IDNs and obfuscated addresses masked.
    if (/^[\p{Script=Han}]+[ \t]*[@＠][ \t]*[\p{Script=Han}]+。[\p{Script=Han}]+$/u.test(address)
      && /(?:输入|群聊里?|聊天里?|对话中|消息里|发送|使用|回复|点了?)[ \t]*[@＠]/.test(address)
      && /(?:没有反应|没反应|不显示|没有候选|请帮|打不开|无法|不能|失败|怎么|点击|点了|没有提示|没有弹出|没有出现)/.test(domain)) return address
    return replacement ?? `${first}***@${domain}`
  })
}

const HIDDEN_VALUE = /^(?:(?:Bearer|Basic|Token)\s+)?(?:\[(?:REDACTED(?:_EMAIL|_URL)?|已隐去|TRUNCATED)\]|\*{3,})$/i
// Single-line log formatters collapse the line breaks inserted by
// redactPrivateKeyBlocks. Only canonicalise an exact, already masked body.
const MASKED_BLOCK = /-----BEGIN ((?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?)-----\s+\[REDACTED\]\s+-----END \1-----/g
// A pretty-printed JSON object inside a log string has escaped whitespace
// after the closing quote. Never accept it inside the masked value itself.
const ESCAPED_FIELD_START = new RegExp(
  `${SECRET_FIELD_NAME}(\\\\+["'])\\s*[:=：]\\s*\\1(?!\\[REDACTED\\](?:\\1(?=[\\s,;)\\]}，。；]|\\\\[nrt]|$)|[\\r\\n]|$))`, 'i',
)

function isPlainSecretFree(value: string): boolean {
  // Different outputs use different markers. A URL serializer percent-encodes
  // the brackets in userinfo, and a header may keep its authentication scheme.
  const shown = value
    .replace(/%5BREDACTED%5D|\[已隐去\]/gi, REDACTED)
    .replace(MASKED_BLOCK, '-----BEGIN $1-----\n[REDACTED]\n-----END $1-----')
    .replace(/(authorization\s*[:=]\s*)(?:Bearer|Basic|Token)\s+(?=\[REDACTED\])/gi, '$1')
  return !ESCAPED_FIELD_START.test(shown) && redactSecretPatterns(shown) === shown && maskEmailAddresses(shown) === shown
}

/**
 * Last check on a redacted string or JSON document. Check decoded names and
 * string values too: a field may itself hold another serialised log entry.
 * Context-specific known values, paths and packed data belong to the caller.
 */
export function isSecretFree(value: string, checkText?: (text: string) => boolean): boolean {
  const pending: unknown[] = [value]
  while (pending.length) {
    const current = pending.pop()
    if (typeof current === 'string') {
      if (HIDDEN_VALUE.test(current)) continue
      if (/^\s*[\[{"]/.test(current) && /[\]}"]\s*$/.test(current)) {
        try {
          const parsed: unknown = JSON.parse(current)
          pending.push(parsed)
          continue
        } catch {
          // A stack trace or already masked value may look like partial JSON.
        }
      }
      if (!isPlainSecretFree(current) || (checkText && !checkText(current))) return false
    } else if (Array.isArray(current)) {
      if (credentialArgumentValues(current.map((item) => typeof item === 'string' ? item : '')).some((item) => item && !HIDDEN_VALUE.test(item))) return false
      for (const item of current) pending.push(item)
    } else if (current && typeof current === 'object') {
      for (const [name, entry] of Object.entries(current)) {
        if (!isPlainSecretFree(name) || (checkText && !checkText(name))) return false
        if (isSensitiveField(name, entry) && entry !== null && entry !== '' && !(typeof entry === 'string' && HIDDEN_VALUE.test(entry))) return false
        pending.push(entry)
      }
    }
  }
  return true
}
