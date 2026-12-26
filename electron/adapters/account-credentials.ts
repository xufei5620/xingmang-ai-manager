// 注册、找回密码、改密码、换账号这几步要用的纯函数：入参校验、从粘贴内容里取重置凭据、替客户取用户名、
// 把账号服务的原话归成几类。这里不发请求、不记状态，也不把服务端原文带出去。
import { randomInt } from 'node:crypto'
import { normalizeEmailVerificationCode } from '../email-verification-code'
import { NewApiNetworkError } from '../new-api-client'
import { classifyNetworkFailure, networkFailureCode, type NetworkFailureReason } from '../network-failure'
import { RealmAccountError } from '../realm-account'
import { assertAllowedKeys, controlCharPattern, parseCleanString, parseRawPassword, rejectAccount } from './account-scope'

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
// 账号服务对用户名、显示名称都只收 20 个字符（new-api 的 model.User 标签）。
const maxNameLength = 20
const maxResetInputLength = 64 * 1024
// 现在发的是 32 位十六进制；留宽一些，服务端换长度时仍交给它判断对不对。
const resetTokenPattern = /^[A-Za-z0-9_-]{4,256}$/
const linkPattern = /https?:\/\/[^\s<>"'，。；、）)\]]+/gi

export interface ParsedAccountRegisterInput {
  readonly username: string
  readonly email: string
  readonly password: string
  readonly verificationCode: string
  readonly inviteCode: string | undefined
}

export interface ParsedAccountResetPasswordInput {
  readonly email: string
  readonly resetInput: string
  readonly newPassword: string
  readonly rememberLogin: boolean | undefined
}

export type ParsedAccountChangePasswordInput =
  | { readonly useResetTemporaryCredential: true; readonly newPassword: string }
  | { readonly useResetTemporaryCredential: false; readonly currentPassword: string; readonly newPassword: string }

interface PasswordBounds {
  readonly passwordMinLength: number
  readonly passwordMaxLength: number
}

function parseEmail(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254 || controlCharPattern.test(value)) {
    return rejectAccount('INVALID_INPUT', '请输入正确的邮箱地址。')
  }
  const email = value.trim().toLowerCase()
  return emailPattern.test(email) ? email : rejectAccount('INVALID_INPUT', '请输入正确的邮箱地址。')
}

export function parseAccountEmailCodeInput(raw: unknown): string {
  return parseEmail(assertAllowedKeys(raw, ['email']).email)
}

export function parseAccountRegisterInput(raw: unknown): ParsedAccountRegisterInput {
  const fields = assertAllowedKeys(raw, ['username', 'email', 'registerPassword', 'verificationCode', 'inviteCode'])
  if (typeof fields.username !== 'string' || fields.username.length > 256 || controlCharPattern.test(fields.username)) {
    return rejectAccount('INVALID_INPUT')
  }
  if (fields.verificationCode !== undefined && (typeof fields.verificationCode !== 'string' || fields.verificationCode.length > 32)) {
    return rejectAccount('EMAIL_CODE_INVALID')
  }
  return {
    username: fields.username.trim(),
    email: parseEmail(fields.email),
    password: parseRawPassword(fields.registerPassword),
    verificationCode: normalizeEmailVerificationCode(fields.verificationCode ?? ''),
    inviteCode: fields.inviteCode === undefined || fields.inviteCode === '' ? undefined : parseCleanString(fields.inviteCode, 64),
  }
}

export function parseAccountResetPasswordInput(raw: unknown): ParsedAccountResetPasswordInput {
  const fields = assertAllowedKeys(raw, ['email', 'resetInput', 'newLoginPassword', 'rememberLogin'])
  if (typeof fields.resetInput !== 'string' || fields.resetInput.length > maxResetInputLength) {
    return rejectAccount('INVALID_INPUT', '粘贴的内容过长，请只复制重置邮件的正文。')
  }
  if (fields.rememberLogin !== undefined && typeof fields.rememberLogin !== 'boolean') return rejectAccount('INVALID_INPUT')
  return {
    email: parseEmail(fields.email),
    resetInput: fields.resetInput,
    newPassword: parseRawPassword(fields.newLoginPassword),
    rememberLogin: fields.rememberLogin,
  }
}

export function parseAccountChangePasswordInput(raw: unknown): ParsedAccountChangePasswordInput {
  const fields = assertAllowedKeys(raw, ['currentPassword', 'newPassword', 'useResetTemporaryCredential'])
  const newPassword = parseRawPassword(fields.newPassword)
  if (fields.useResetTemporaryCredential === true) {
    if (fields.currentPassword !== undefined) return rejectAccount('INVALID_INPUT')
    return { useResetTemporaryCredential: true, newPassword }
  }
  if (fields.useResetTemporaryCredential !== undefined) return rejectAccount('INVALID_INPUT')
  return { useResetTemporaryCredential: false, currentPassword: parseRawPassword(fields.currentPassword), newPassword }
}

export function parseAccountDisplayNameInput(raw: unknown): string {
  const { displayName } = assertAllowedKeys(raw, ['displayName'])
  if (typeof displayName !== 'string' || controlCharPattern.test(displayName)) return rejectAccount('INVALID_INPUT', '请输入有效的名称。')
  const name = displayName.trim()
  if (!name) return rejectAccount('INVALID_INPUT', '请输入名称。')
  if (name.length > maxNameLength) return rejectAccount('INVALID_INPUT', `名称最多 ${maxNameLength} 个字符。`)
  return name
}

/** 本机账号记录的编号是固定形状的摘要，形状不对的一律当作没有这条记录。 */
export function parseSavedAccountIdInput(raw: unknown): string {
  const { savedAccountId } = assertAllowedKeys(raw, ['savedAccountId'])
  if (typeof savedAccountId !== 'string') return rejectAccount('INVALID_INPUT')
  return /^[a-f0-9]{64}$/.test(savedAccountId) ? savedAccountId : rejectAccount('SAVED_ACCOUNT_NOT_FOUND')
}

export function parseLoginDeviceIdInput(raw: unknown): string {
  return parseCleanString(assertAllowedKeys(raw, ['deviceSessionId']).deviceSessionId, 64)
}

export function assertPasswordLength(password: string, bounds: PasswordBounds): void {
  const length = Array.from(password).length
  if (length < bounds.passwordMinLength || length > bounds.passwordMaxLength) {
    rejectAccount('INVALID_INPUT', `密码长度需为 ${bounds.passwordMinLength} 到 ${bounds.passwordMaxLength} 位。`)
  }
}

/**
 * 从客户粘贴的链接、整封邮件或单独一串重置码里取出重置凭据。只认当前账号服务自己的链接，
 * 邮件里别的链接一概不看；认出几个不一样的就请客户重新复制，不替他挑一个。
 */
export function resolveResetToken(text: string, origin: string, email: string): string {
  const content = text.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim()
  if (!content) return rejectAccount('INVALID_INPUT', '请粘贴重置邮件中的链接。')
  const tokens = new Set<string>()
  let foreignLink = false
  for (const raw of content.match(linkPattern) ?? []) {
    let url: URL
    try { url = new URL(raw.replace(/&amp;/gi, '&')) } catch { continue }
    const found = url.searchParams.getAll('token')
    if (!found.length) continue
    if (url.origin !== origin) { foreignLink = true; continue }
    // 邮件里的邮箱没有转义，地址中的加号会被读成空格。
    const owner = url.searchParams.get('email')?.trim().replace(/ /g, '+').toLowerCase()
    if (owner && owner !== email) return rejectAccount('INVALID_INPUT', '这个重置链接属于另一个邮箱，请使用发送到当前邮箱的邮件。')
    for (const token of found) {
      if (!resetTokenPattern.test(token)) return rejectAccount('INVALID_INPUT', '重置链接不完整，请重新复制。')
      tokens.add(token)
    }
  }
  if (!tokens.size && !foreignLink) {
    if (resetTokenPattern.test(content)) return content
    for (const match of content.matchAll(/重置码\s{0,8}[:：]?\s{0,8}([A-Za-z0-9_-]{4,256})/g)) tokens.add(match[1])
  }
  if (tokens.size > 1) return rejectAccount('INVALID_INPUT', '粘贴的内容里有多个不同的重置链接，请只复制最新一封邮件中的链接。')
  const [token] = tokens
  if (token) return token
  return rejectAccount('INVALID_INPUT', foreignLink
    ? '这个重置链接不属于当前账号，请使用当前账号的重置邮件。'
    : '没有找到重置链接，请粘贴完整的重置邮件或其中的链接。')
}

/**
 * 注册时替客户想好的用户名，依次试：先用邮箱 @ 前面那段，被占用了再接一段随机数字。
 * 界面不显示用户名，所以撞名由这里自己换，不去问客户。
 */
export function buildUsernameCandidates(username: string, email: string, count: number, random: (limit: number) => number = randomInt): string[] {
  const base = Array.from(username || email.split('@')[0]).slice(0, maxNameLength).join('')
  const candidates = [base]
  while (candidates.length < count) {
    const suffix = String(random(1_000_000)).padStart(6, '0')
    const next = `${Array.from(base).slice(0, maxNameLength - suffix.length).join('')}${suffix}`
    if (!candidates.includes(next)) candidates.push(next)
  }
  return candidates
}

export type AccountRefusal =
  | 'username-taken'
  | 'email-taken'
  | 'email-rule'
  | 'code'
  | 'reset-link'
  | 'too-frequent'
  | 'registration-closed'
  | 'original-password'
  | 'no-password'
  | 'needs-other-proof'

// 与 src/renderer-v2/features/auth/account-errors.ts 对照同一份 docs/RECON-new-api.md；主进程不 import src，所以各有一份。
const refusalPatterns: ReadonlyArray<readonly [AccountRefusal, RegExp]> = [
  ['username-taken', /username\s+already\s+exists|用户名已存在/i],
  ['email-taken', /email(\s+address)?\s+is\s+already\s+in\s+use|邮箱地址已被占用|该邮箱已注册/i],
  ['email-rule', /(email|邮箱).*(whitelist|白名单|alias|别名)|not allowed by the administrator.s email policy|不符合管理员设置的邮箱规则/i],
  ['reset-link', /password reset link is invalid or has expired|重置链接(非法|无效)(或已过期)?/i],
  ['code', /verification\s+code.*(incorrect|invalid|expired)|验证码(错误|不正确|已过期|已失效)/i],
  ['too-frequent', /频繁|please wait .*before requesting|too many requests|HTTP 429/i],
  ['registration-closed', /registration has been disabled|注册(功能)?已(关闭|禁用)|管理员关闭了(新用户|通过密码进行)注册/i],
  ['original-password', /original password is incorrect|原密码错误/i],
  ['no-password', /this account has no password set|当前账号未设置密码/i],
  ['needs-other-proof', /additional verification required|需要进一步验证|does not support security verification|当前认证方式不支持安全验证/i],
]

export function resolveAccountRefusal(cause: unknown): AccountRefusal | null {
  if (!(cause instanceof Error) || cause instanceof NewApiNetworkError || cause instanceof RealmAccountError) return null
  return refusalPatterns.find(([, pattern]) => pattern.test(cause.message))?.[0] ?? null
}

// 这几种失败时请求根本没送到；其余的服务端可能已经照办，只是回话没到。
const neverSentReasons: ReadonlySet<NetworkFailureReason> = new Set(['offline', 'dns', 'tls', 'certDate', 'proxy'])

const networkChangedCode = 'ERR_NETWORK_CHANGED'

/** 失败以后，服务端有没有可能其实已经照办了。说不准的一律算有可能。 */
export function requestMayHaveLanded(cause: unknown): boolean {
  // 网络切换也归在「没连网」里，可它断的是正在走的请求，对面可能已经收到了。
  if (cause instanceof NewApiNetworkError) return cause.failureCode === networkChangedCode || !neverSentReasons.has(cause.reason)
  if (cause instanceof RealmAccountError) {
    if (cause.code !== 'NETWORK') return ['TIMEOUT', 'ABORTED', 'STALE', 'UNAVAILABLE', 'PROTOCOL'].includes(cause.code)
    if (cause.cause === undefined) return false
    const reason = classifyNetworkFailure(cause.cause)
    return reason === null || networkFailureCode(cause.cause) === networkChangedCode || !neverSentReasons.has(reason)
  }
  if (!(cause instanceof Error)) return true
  // 认不出原因的传输失败（例如 HTTP/2 半路断开）会原样抛上来，它们带着网络层的代码，不是服务端回的拒绝。
  return networkFailureCode(cause) !== null || cause instanceof TypeError || /HTTP 5\d\d|响应格式异常|安全上限|^terminated$/.test(cause.message)
}
