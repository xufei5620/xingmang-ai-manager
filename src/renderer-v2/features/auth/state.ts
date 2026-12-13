import type { AccountLoginResult, AccountSessionState, AccountSiteId } from '../../../../electron/ipc-contract'
import { classifyNetworkFailure, networkFailureMessages, networkFailureReasonForMessage, resolveNetworkFailureMessage } from '../../../../electron/network-failure'
import { accountSiteId } from '../../account-context'
import { matchAccountError } from './account-errors'
import { stripIpcErrorPrefix } from '../../ipc-error-prefix'
import type { WindowOs } from '../app/window-os'

export interface RegistrationDraft { email: string; username: string; password: string; code: string; invite: string; agreed: boolean }
// 没勾协议不算哪一格填错：注册框在别的都填对以后弹框问一句（D49），所以不在这里报。
export type RegistrationErrors = Partial<Record<Exclude<keyof RegistrationDraft, 'agreed'>, string>>
export type RecoveryCodeResult = { ok: true; token: string; source: 'code' | 'link' } | { ok: false; error: string }

export const accountSources = {
  solov: { label: '星芒账号', website: 'https://xm.solov.cc', supportsPasswordReset: true },
  'solov-api': { label: '历史账号', website: 'https://api.solov.cc', supportsPasswordReset: false },
} as const

export function isEmail(value: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value.trim())
}

/**
 * 中文输入法下最常见的邮箱「看着对、其实不对」：全角的＠、句号和首尾空格（含全角空格）。
 * 这些替用户改掉就行，不值得报一句「请填写正确的邮箱」让他自己去找哪里错了。
 */
export function normalizeEmail(value: string): string {
  return value.replace(/[＠﹫]/g, '@').replace(/[。．｡]/g, '.').replace(/^[\s\u3000]+|[\s\u3000]+$/g, '')
}

/**
 * 登录框「用户名或邮箱」那一格：拿注册邮箱登录的，全角＠、句号按注册那边的口径改成半角，
 * 否则注册时替他改好的邮箱，登录时又对不上（F2）。用户名照旧只去首尾空格；改完仍不像邮箱的
 * 也不动，免得把用户名里本来就有的字改成他没打过的样子。
 */
export function normalizeLoginAccount(value: string): string {
  const trimmed = value.trim()
  if (!/[@＠﹫]/.test(trimmed)) return trimmed
  const email = normalizeEmail(trimmed)
  return isEmail(email) ? email : trimmed
}

// 国内客户最常用的几家邮箱，按「@ 后面去掉最后一段」的名字和正确后缀记。
const commonEmailProviders: ReadonlyArray<{ name: string; suffix: string }> = [
  { name: 'qq', suffix: 'com' }, { name: '163', suffix: 'com' }, { name: '126', suffix: 'com' }, { name: 'sina', suffix: 'com' },
  { name: 'foxmail', suffix: 'com' }, { name: 'gmail', suffix: 'com' }, { name: 'outlook', suffix: 'com' }, { name: 'hotmail', suffix: 'com' },
  { name: 'yeah', suffix: 'net' }, { name: '139', suffix: 'com' },
]
// 后缀的手滑写法。qq.cn 不是 QQ 邮箱能收信的地址，单独给 qq 算手滑；sina.cn 是真实邮箱，不能一刀切把 .cn 当错。
const suffixTypos: Readonly<Record<string, readonly string[]>> = {
  com: ['con', 'cm', 'co', 'cmo', 'ocm', 'om', 'comm', 'cpm', 'vom', 'xom', 'coom'],
  net: ['ne', 'nte', 'nt', 'met', 'bet', 'nett'],
}
const providerOnlySuffixTypos: Readonly<Record<string, readonly string[]>> = { qq: ['cn'] }
// 离常见邮箱只差一个字、但本身就是真实邮箱的，别去「纠正」。
const otherRealEmailDomains: readonly string[] = ['mail.com', 'email.com']

/** 相邻两字母对调也只算一步（gmial → gmail），这正是打字最常见的错。 */
function typoDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i === 0 ? j : j === 0 ? i : 0))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1)
    }
  }
  return rows[a.length][b.length]
}

function suffixMatches(actual: string, expected: string, name: string): boolean {
  return actual === expected || (suffixTypos[expected] ?? []).includes(actual) || (providerOnlySuffixTypos[name] ?? []).includes(actual)
}

/**
 * 「你是不是想填」的建议：只认常见邮箱的拼写错误，认不出就返回 null。
 * 只是提示，不拦——服务端对邮箱域名不设限，客户用小众或公司邮箱完全合法。
 * 数字邮箱（163/126/139）互相只差一两个字，只纠后缀、不纠名字，免得把真 126 改成 163；
 * 名字太短的（qq）同理。
 */
export function suggestEmailCorrection(value: string): string | null {
  const email = normalizeEmail(value)
  if (!isEmail(email)) return null
  const at = email.lastIndexOf('@')
  const local = email.slice(0, at)
  const domain = email.slice(at + 1).toLowerCase()
  const dot = domain.lastIndexOf('.')
  const name = domain.slice(0, dot)
  const suffix = domain.slice(dot + 1)
  if (otherRealEmailDomains.includes(domain) || commonEmailProviders.some((provider) => domain === `${provider.name}.${provider.suffix}`)) return null
  const sameName = commonEmailProviders.find((provider) => provider.name === name)
  if (sameName) return suffixMatches(suffix, sameName.suffix, sameName.name) ? `${local}@${sameName.name}.${sameName.suffix}` : null
  if (!/^[a-z]{4,}$/.test(name)) return null
  const near = commonEmailProviders.filter((provider) => /^[a-z]{4,}$/.test(provider.name) && typoDistance(name, provider.name) === 1)
  if (near.length !== 1 || !suffixMatches(suffix, near[0].suffix, near[0].name)) return null
  return `${local}@${near[0].name}.${near[0].suffix}`
}

export function parseRecoveryCode(value: string, expectedOrigin?: string): RecoveryCodeResult {
  const text = value.trim()
  if (!text) return { ok: false, error: '请粘贴邮件里的重置码或链接' }
  if (/\s/.test(text)) return { ok: false, error: '重置码不能包含空格或换行，请重新复制' }
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    let url: URL
    try { url = new URL(text) } catch { return { ok: false, error: '链接格式不完整，请重新复制邮件中的链接' } }
    if (!['https:', 'http:'].includes(url.protocol)) return { ok: false, error: '只支持邮件中的 HTTP 或 HTTPS 链接' }
    if (expectedOrigin && url.origin !== expectedOrigin) return { ok: false, error: '重置链接不属于所选账号来源，请使用该账号的重置邮件' }
    const tokens = url.searchParams.getAll('token')
    if (tokens.length !== 1) return { ok: false, error: tokens.length ? '链接中包含多个重置码，请重新获取邮件' : '链接中没有重置码，请复制邮件中的完整链接' }
    const token = tokens[0]
    if (!token || /\s/.test(token)) return { ok: false, error: '链接中的重置码为空或包含空格，请重新获取邮件' }
    return { ok: true, token, source: 'link' }
  }
  return { ok: true, token: text, source: 'code' }
}

// 注册表单的本地校验只为省一次往返并给中文提示，服务端才是权威。长度规则
// 不是猜的：new-api 的 model.User 结构体标签是 Username `validate:"max=20"`、
// Password `validate:"min=8,max=20"`，用户名没有下限也没有字符集限制，所以这里
// 同样不加下限——否则两位的用户名服务端收、客户端却先拦下来（审查总表 R-G10）。
// 旧版渲染层 src/components/account/validation.ts 有同一份规则，这是 I6/I7 下
// 的有意重复（renderer-v2 不 import 旧界面，两边各自带单测）。
const maxUsernameLength = 20
const minPasswordLength = 8
const maxPasswordLength = 20
// model.User.AffCode 是 varchar(32)，默认生成 4 位，列宽才是真正的上限。
const maxInviteCodeLength = 32

/**
 * 注册时替用户想好的用户名：邮箱 @ 前面那段。服务端对用户名只限长度（上面的注释），
 * 所以合规只需要按字符截到 20 位；按码点截，免得把一个表情或生僻字劈成半个。
 * 还没打到 @ 时整段都算前缀，用户边敲邮箱边能看到用户名跟着变。
 */
export function usernameFromEmail(email: string): string {
  const local = email.trim().split('@')[0] ?? ''
  return Array.from(local).slice(0, maxUsernameLength).join('')
}

function looksLikeInviteLink(value: string): boolean {
  return /^https?:\/\//i.test(value) || value.includes('aff=') || /\/(sign-up|register)\b/i.test(value)
}

/** 既接受裸邀请码，也接受邀请海报上那种没带协议头的链接；空值合法（邀请码可不填）。 */
export function parseInviteCode(value: string): string {
  const text = value.trim()
  if (!text) return ''
  if (!looksLikeInviteLink(text)) return text
  const query = text.includes('?') ? text.slice(text.indexOf('?') + 1) : text
  return new URLSearchParams(query).get('aff')?.trim() ?? ''
}

/** codeSent：这次打开注册框以后点过「获取验证码」没有；没点过就先叫人去点，缺省 = 点过（旧说法）。 */
export function validateRegistration(draft: RegistrationDraft, verificationRequired: boolean, codeSent = true): RegistrationErrors {
  const errors: RegistrationErrors = {}
  const username = draft.username.trim()
  const invite = draft.invite.trim()
  if (!isEmail(normalizeEmail(draft.email))) errors.email = '请填写正确的邮箱'
  if (!username) errors.username = '请填写用户名'
  else if (Array.from(username).length > maxUsernameLength) errors.username = `用户名不能超过 ${maxUsernameLength} 位`
  if (draft.password.length < minPasswordLength) errors.password = `密码至少 ${minPasswordLength} 位`
  else if (draft.password.length > maxPasswordLength) errors.password = `密码不能超过 ${maxPasswordLength} 位`
  if (verificationRequired && !draft.code.trim()) errors.code = codeSent ? '请填写邮件中的验证码' : '请先点「获取验证码」，再填写邮件中的验证码'
  if (invite) {
    const parsed = parseInviteCode(invite)
    if (!parsed) errors.invite = '邀请链接中没有邀请码，请检查后重试'
    else if (parsed.length > maxInviteCodeLength) errors.invite = `邀请码不能超过 ${maxInviteCodeLength} 位`
  }
  return errors
}

/** 找回密码第 3 步客户自己设的新密码：长度规则与注册同一套，账号服务那边也是 8 到 20 位。 */
export function validateNewPassword(password: string, confirm: string): { password?: string; confirm?: string } {
  const errors: { password?: string; confirm?: string } = {}
  if (password.length < minPasswordLength) errors.password = `新密码至少 ${minPasswordLength} 位`
  else if (password.length > maxPasswordLength) errors.password = `新密码不能超过 ${maxPasswordLength} 位`
  if (!confirm) errors.confirm = '请再次输入新密码'
  else if (password !== confirm) errors.confirm = '两次密码不一致'
  return errors
}

export function remainingCooldown(deadline: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000))
}

/**
 * 登录、注册、找回密码失败后，红字下面该给客户哪种出口：
 * - credentials：账号或密码不对 → 找回密码 / 去注册；
 * - code：验证码、重置码不对或过期 → 重新获取；
 * - taken：邮箱或用户名已经注册过 → 去登录 / 找回密码；
 * - offline：这台电脑没网 → 网络回来自动提示，再试一次；
 * - unreachable / network：连不上账号服务、当前网络有问题 → 再试一次；
 * - support：封号、关了注册这类，重试没用 → 只给找客服；
 * - keychain：Mac 钥匙串这次没放行，重开星芒系统会再问 → 重新打开星芒 / 找客服；
 * - wait：试得太频繁，要等一会儿，马上再点没用；
 * - final：重试也没用、又不是客服能解的（本机存储满、需要去浏览器验证）；
 * - unknown：说不清的兜底 → 再试一次。
 */
export type AuthFailureKind = 'credentials' | 'code' | 'taken' | 'offline' | 'unreachable' | 'network' | 'support' | 'keychain' | 'wait' | 'final' | 'unknown'

export interface AuthFailure {
  message: string
  kind: AuthFailureKind
}

// 超时、连接被切断这两种，客户那边最常见的真实原因是开着加速器或代理软件，
// 和注册窗读设置那一路（registrationUnreachableMessage）同一个说法。
export const authOfflineMessage = '网络未连接，请联网后重试。'
export const authUnreachableMessage = '无法连接账号服务。如开启了加速器或代理软件，请先关闭；如仍无法连接，请切换网络（如手机热点）后重试。'
const authNetworkFallbackMessage = '无法连接账号服务，请检查网络后重试。'

/** 去掉 IPC 包装（「Error invoking remote method …」和紧跟着的错误类名），剩下服务端或主进程的原话。 */
function unwrappedReason(message: string): string {
  return stripIpcErrorPrefix(message).trim()
}

/**
 * 服务端或主进程已经写好的中文原话，去掉 IPC 包装后原样给客户看。只放行纯中文的：
 * 带英文字母的多半是堆栈、地址或错误码，客户看不懂，这时宁可只说「失败」。
 */
function plainChineseReason(message: string): string | null {
  const text = unwrappedReason(message).replace(/[。.！!，,；;\s]+$/, '')
  if (!text || text.length > 80 || /[A-Za-z]/.test(text) || !/[\u4e00-\u9fff]/.test(text)) return null
  return text
}

export const verificationMailboxMissingMessage = '该邮箱无法接收邮件，请检查是否填写正确，或更换常用邮箱（如 QQ 邮箱）后重试。'
export const verificationMailNotSentMessage = '验证码邮件发送失败（非本机网络问题）。请更换常用邮箱（如 QQ 邮箱）后重试；如仍失败，请联系客服。'
export const verificationNotSentMessage = '账号服务响应异常，验证码未发送。请点击「重试」；如持续失败，请点击下方「切换连接线路」后重试。'

/**
 * 「获取验证码」时服务器发信那一步失败：new-api 的 SendEmailVerification 把发信邮箱（SMTP）的原话
 * 原样回来，没有错误码、也不说是哪一步。以前这些话要么落到「稍后重试」，要么被下面的宽正则认错：
 * 「dial tcp …: i/o timeout」（服务器连不上自己的发信邮箱）被说成客户网络不好，「550 User does not
 * exist」被服务端那张表里登录的那条说成「用户名或密码错误」。
 *
 * 收件人不存在只能按字面猜：5xx 加 user / mailbox / recipient 和 not found / unknown 这类词。
 * 「550 Mailbox not found or access denied」也是 QQ 系发信邮箱「发件人被限制」时的说法，分不出，
 * 带 access denied 的就不说成地址写错。限流那几句（421 too many 等）留给后面的「请求太频繁」。
 */
function verificationMailFailure(message: string): AuthFailure | null {
  const text = unwrappedReason(message)
  if (/429|频繁|too many|rate limit/i.test(text)) return null
  const mailboxMissing = /no such user|user (does not exist|unknown|not found)|enter a valid email address/i.test(text)
    || (/^5\d\d\b/.test(text) && /user|mailbox|recipient/i.test(text) && /not found|unknown|invalid|does not exist|no such/i.test(text) && !/access denied/i.test(text))
  if (mailboxMissing) return { message: verificationMailboxMissingMessage, kind: 'final' }
  if (/^[45]\d\d\b|\bsmtp\b|dial tcp|\bEOF\b|short response/i.test(text)) return { message: verificationMailNotSentMessage, kind: 'final' }
  return null
}

export const authDiskFullMessage = '系统盘空间不足，请清理后再登录。'

/**
 * Mac 上星芒每换一版，第一次读本机登录信息系统都会弹钥匙串密码框（registry/tutorials.ts 的
 * macKeychainTutorialDetail）。客户点了拒绝或把框关了，这次运行里就一直读不到，重开星芒系统会再问一次。
 * 以前这里只说「完全退出软件后重试」，客户不知道重开以后那个框要怎么点。
 */
export const macKeychainRefusedMessage = 'Mac 钥匙串未授权，星芒无法读取本机登录信息，已保存的账号不受影响。请点击「重新打开星芒」，在钥匙串弹窗中输入本机开机密码并点击「始终允许」。如持续提示密码错误，请尝试以前使用的开机密码。'

/** os 只用来认 Mac 的钥匙串那一种；缺省按不是 Mac 处理。 */
export function authFailure(error: unknown, action: string, online = true, os?: WindowOs): AuthFailure {
  // 通道名和类名不参与下面的判断：account:change-password、account:reset-password 里的 password
  // 会被「用户名|密码」那条认走，重置、设新密码认不出的失败一律成了「账号或密码不正确」（#1236）。
  const message = stripIpcErrorPrefix(errorText(error))
  // 本机账号库存满（全面检测 Q40）。放在「安全存储」之前：以前满了也报存储不可用，
  // 用户被叫去重启软件。文案与主进程 realm-account.ts 那句一致（electron 不 import src，有意重复）。
  if (/保存的账号已满/.test(message)) return { message: '本机保存的账号已满（最多 16 个）。请先在「切换账号」中移除一个不再使用的账号，再登录。', kind: 'final' }
  // 主进程分得出是系统钥匙串没放行（realm-account-vault.ts 的 realmVaultKeyStoreRefusedMessage，那边带
  // node:crypto 值导入不了，有意重复）。Windows 上同一句、文件读不出来那些，照旧走下面那句。
  if (os === 'mac' && /系统加密服务没有放行/.test(message)) return { message: macKeychainRefusedMessage, kind: 'keychain' }
  // 系统盘满了、本机账号库写不进去（realm-account-vault.ts 的 realmVaultDiskFullMessage，同样有意重复）。
  // 以前跟下面那句一样叫客户重开、找客服，重开多少次盘还是满的。前半句也是「账号安全存储不可用」，所以排在前面。
  if (/账号安全存储不可用：磁盘空间不足/.test(message)) return { message: authDiskFullMessage, kind: 'final' }
  if (/账号安全存储不可用|本地账号存储/.test(message)) return { message: '暂时无法读取本机登录信息，已保存的数据不受影响。请完全退出并重新打开星芒；如仍有问题，请点击「联系客服」。', kind: 'support' }
  // 两步验证第二步的几句已经是给用户看的话，原样上屏；不然会被下面「验证码」「频繁」两条宽正则改写。
  const twoFactor = twoFactorMessages.find((text) => message.includes(text))
  if (twoFactor) return { message: twoFactor, kind: 'final' }
  if (requiresBrowserAuthentication(error)) return { message: '该账号已开启双重验证，星芒暂不支持此验证方式。请前往账号官网登录，或联系官网客服。', kind: 'final' }
  // 主进程已经把受限网络下的失败分好类并写好了中文（DNS / 证书被替换 / 门户认证
  // 未完成 / 连接被切断），原样上屏。放在启发式之前：下面那几条正则宽到会把
  // 「证书被替换」也说成「连接超时」，那会让用户在一个换网络才能解决的问题上
  // 一遍遍重试密码。文案只有 electron/network-failure.ts 一份，不在这里复述；
  // 只有没网、超时、被切断三种换成登录框自己的说法（上面两句）。没经主进程分类的
  // 原始错误码（ECONNREFUSED、ENOTFOUND 这类）也按同一张表认。
  const reason = classifyNetworkFailure(message)
  if (!online || reason === 'offline') return { message: authOfflineMessage, kind: 'offline' }
  if (reason === 'timeout' || reason === 'refused') return { message: authUnreachableMessage, kind: 'unreachable' }
  // 代理要账号密码是 proxy 里的一种，说法不同（D32），按原句认回来。
  if (reason) return { message: resolveNetworkFailureMessage(message) ?? networkFailureMessages[reason], kind: 'network' }
  // 发验证码时服务器发信失败的原话要在服务端那张表之前认：表里登录那条会把「User does not exist」认走。
  const sendingCode = action === '发送验证码'
  const mail = sendingCode ? verificationMailFailure(message) : null
  if (mail) return mail
  // The precise new-api table runs before the heuristics below: those are broad
  // enough to swallow a message whose real cause the server already named. A
  // change-password failure saying the original password is wrong would
  // otherwise hit /密码|password/ and come out as "账号或密码不正确".
  const known = matchAccountError(message)
  if (known) return { message: known.friendly, kind: known.kind ?? 'unknown' }
  if (/429|频繁|too many|rate limit/i.test(message)) return { message: '请求过于频繁，请 1 分钟后重试', kind: 'wait' }
  if (/已存在|占用|already exists/i.test(message)) return { message: '用户名或邮箱已被使用，请检查后重试', kind: 'taken' }
  // 发验证码那一步还没有验证码可错：主进程的「发送邮箱验证码失败，服务返回 HTTP 403」（对面回了一张网页）
  // 只因为带着「验证码」三个字，以前被说成验证码不对。
  if (!sendingCode && /验证码|verification code/i.test(message)) return { message: '验证码不正确或已过期，请重新获取', kind: 'code' }
  if (/重置/.test(action) && /token|重置码|expired|过期/i.test(message)) return { message: '重置码已失效，请重新获取邮件', kind: 'code' }
  // 重置、设新密码这两步客户没输过账号密码，「密码不对」只信上面服务端那张表里的准话（原密码错误等）：
  // 主进程自己的兜底「重置密码失败，服务返回 HTTP 500」句子里就带「密码」，不能拿来认。
  const choosingPassword = action === '重置密码' || action === '设新密码'
  if (!choosingPassword && /用户名|密码|credential|password|unauthorized/i.test(message)) return { message: '账号或密码不正确，请检查后重试', kind: 'credentials' }
  if (/timeout|timed.?out|超时|network|fetch|connect|网络/i.test(message)) return { message: authNetworkFallbackMessage, kind: 'unreachable' }
  if (/turnstile|人机/i.test(message)) return { message: '账号服务需要进行安全验证，请在浏览器中完成后重试', kind: 'final' }
  const plain = plainChineseReason(message)
  if (plain) return { message: `${action}失败：${plain}。`, kind: 'unknown' }
  // 剩下的是直连那头回了别的服务的话（如 Not Found）、本机网络软件弄坏连接这类，换条线路比「稍后重试」管用。
  if (sendingCode) return { message: verificationNotSentMessage, kind: 'unknown' }
  return { message: `${action}失败，已保留输入内容，请稍后重试`, kind: 'unknown' }
}

export function authErrorMessage(error: unknown, action: string): string {
  return authFailure(error, action).message
}

/**
 * 主进程此刻登着的，是不是刚登上的这个账号。登录结果只说明「刚才登上了」：之后服务端可能
 * 已经把这次登录结束了（2026-10-27 找回密码时改密码撞上服务端的空当，登录被作废，界面却照着
 * 登录结果摆成已登录）。进软件、记密码之前都先问这一句。
 */
export function sessionMatchesLogin(live: AccountSessionState | null, result: AccountLoginResult, siteId: AccountSiteId): boolean {
  return Boolean(live?.authenticated && live.account && live.account.userId === result.account.userId && accountSiteId(live) === siteId
    && accountSiteId(result) === siteId)
}

/**
 * 改密码这次失败，能不能说明新密码没设上。服务端明说不改的（试得太频繁、要先去官网验证这类）能；
 * 没等到回话、连不上、说不清是什么错的不能：服务端可能已经改好了，只是回话没到，或者这次登录
 * 在改的半路被结束了。
 */
export function passwordChangeOutcomeUnknown(kind: AuthFailureKind): boolean {
  return kind === 'offline' || kind === 'unreachable' || kind === 'network' || kind === 'unknown'
}

/**
 * 创建账号窗口一打开就要先读一次注册设置（要不要邮箱验证码），读不到「创建账号」就点不了。
 * 读不到时怎么说、要不要自动再试，集中在这里：
 * - 这台电脑本身没网：直说没网，等系统报「网络回来了」再自动重读，不叫人去点按钮；
 * - 超时 / 被切断 / 域名解析不到：多半是一时的，先自动再试一次再报红；
 * - 超时、被切断这两种最常见的真实原因是客户开着加速器或代理软件（星芒自己的加速 10-30 已下线，
 *   不再说「别的」），先叫人关掉，还不行再照 network-failure.ts 那张表叫人换个网络。
 */
export const registrationOfflineMessage = '网络未连接，联网后将自动重新读取。'
export const registrationUnreachableMessage = '无法连接账号服务。如开启了加速器或代理软件，请先关闭；如仍无法连接，请切换网络（如手机热点）后点击「重新读取」。'

export interface RegistrationStatusFailure {
  message: string
  /** 第一次失败时值得自动再试一次。 */
  retry: boolean
  /** 电脑本身没网：等 online 事件自动重读。 */
  offline: boolean
}

export function registrationStatusFailure(error: unknown, online: boolean): RegistrationStatusFailure {
  const reason = networkFailureReasonForMessage(errorText(error))
  if (!online || reason === 'offline') return { message: registrationOfflineMessage, retry: false, offline: true }
  const retry = reason === 'timeout' || reason === 'refused' || reason === 'dns'
  if (reason === 'timeout' || reason === 'refused') return { message: registrationUnreachableMessage, retry, offline: false }
  return { message: authErrorMessage(error, '读取账号设置'), retry, offline: false }
}

// 与 electron/new-api-client.ts 的原文一致（electron 不 import src，有意重复一份）。
// 这句是主进程已经收下密码、等第二步的信号；旧界面照旧把它当报错显示。
const twoFactorChallengeMessage = '此账号需要双重验证，请先完成验证'
const twoFactorExpiredMessage = '验证已超时，请重新输入密码登录'
const twoFactorMessages = [twoFactorExpiredMessage, '验证码错误或已过期，请输入验证器中的最新验证码后重试', '尝试过于频繁，请稍后重试']

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : ''
}

export function isTwoFactorChallenge(error: unknown): boolean {
  return errorText(error).includes(twoFactorChallengeMessage)
}

export function isTwoFactorExpired(error: unknown): boolean {
  return errorText(error).includes(twoFactorExpiredMessage)
}

export type TwoFactorCodeResult = { ok: true; code: string } | { ok: false; error: string }

/** 验证器的数字常被抄成「123 456」或带全角数字，替用户理顺；备用码原样交给服务端判断。 */
export function parseTwoFactorCode(value: string, backup: boolean): TwoFactorCodeResult {
  const text = value.trim()
  if (backup) return text ? { ok: true, code: text } : { ok: false, error: '请输入备用码' }
  const code = text.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0)).replace(/[\s\u3000-]/g, '')
  return /^\d{6}$/.test(code) ? { ok: true, code } : { ok: false, error: '请输入验证器里的 6 位数字' }
}

export function requiresBrowserAuthentication(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /TWO_FACTOR_REQUIRED|双重验证|两步验证|2fa|two.factor/i.test(message)
}
