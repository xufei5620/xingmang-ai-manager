import type {
  LoginActionResult,
  LoginAuthMode,
  LoginErrorAction,
  LoginErrorState,
  LoginSite,
  LoginStep,
  LoginSubmitPayload,
} from './types'

const emailCorrections: Readonly<Record<string, string>> = {
  'qq.con': 'qq.com',
  'qq.cn': 'qq.com',
  'qq.cm': 'qq.com',
  '163.con': '163.com',
  '163.cm': '163.com',
  'gmial.com': 'gmail.com',
  'gmail.con': 'gmail.com',
  'gamil.com': 'gmail.com',
  'outlok.com': 'outlook.com',
}

const mailboxNames: Readonly<Record<string, string>> = {
  'qq.com': 'QQ 邮箱',
  '163.com': '163 邮箱',
  '126.com': '126 邮箱',
  'gmail.com': 'Gmail',
  'outlook.com': 'Outlook',
  'icloud.com': 'iCloud 邮箱',
}

export const defaultPasswordMinLength = 8
export const defaultPasswordMaxLength = 20
export const offlineFailureMessage = '网络未连接，请检查后重试'
export const requestFailureMessage = '请求未完成，请重试'

/** 主进程已按原因给出安全的提示，只有没拿到内容才用离线兜底。 */
export function buildLoginNetworkError(customerMessage: string, field: LoginErrorState['field'], problemCode?: string): LoginErrorState {
  return {
    message: customerMessage.trim() ? customerMessage : offlineFailureMessage,
    field,
    problemCode,
    highlightBox: false,
    action: { kind: 'network-settings', label: '网络设置' },
  }
}

export function normalizeEmailInput(raw: string): string {
  return raw.trim().replace(/[＠﹫]/g, '@').replace(/[。．｡]/g, '.')
}

export function isValidEmail(email: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
}

export function suggestEmailTypo(email: string): string {
  const parts = email.trim().toLowerCase().split('@')
  if (parts.length !== 2) return ''
  const [local, domain] = parts
  if (!local) return ''
  const fixed = emailCorrections[domain]
  return fixed ? `${local}@${fixed}` : ''
}

export function resolveMailboxLabel(email: string): string {
  const domain = email.trim().toLowerCase().split('@')[1] ?? ''
  const label = mailboxNames[domain]
  if (!label) return '打开邮箱'
  return /^[A-Za-z]/.test(label) ? `打开 ${label}` : `打开${label}`
}

export function resolvePasswordLengthBounds(minLength?: number, maxLength?: number): { readonly minLength: number; readonly maxLength: number } {
  const min = typeof minLength === 'number' && Number.isInteger(minLength) && minLength > 0 ? minLength : defaultPasswordMinLength
  const rawMax = typeof maxLength === 'number' && Number.isInteger(maxLength) && maxLength > 0 ? maxLength : defaultPasswordMaxLength
  return { minLength: min, maxLength: Math.max(min, rawMax) }
}

export function measurePasswordLength(value: string): number {
  return [...value].length
}

export function isPasswordLengthValid(
  value: string,
  minLength = defaultPasswordMinLength,
  maxLength = defaultPasswordMaxLength,
): boolean {
  const bounds = resolvePasswordLengthBounds(minLength, maxLength)
  const length = measurePasswordLength(value)
  return length >= bounds.minLength && length <= bounds.maxLength
}

export function deriveUsernameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? ''
  return [...local].slice(0, 20).join('')
}

/** 从整封邮件文本或 URL 中识别重置链接 token。 */
export function extractResetToken(raw: string): string {
  const cleaned = raw.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/&amp;/g, '&')
  const match = cleaned.match(/[?&]token=([\w-]{8,})/) ?? cleaned.match(/(?<![\w-])([0-9a-f]{32})(?![\w-])/i)
  return match ? match[1] : ''
}

/** 支持粘贴整段通知文本时抽取 6 位验证码，并转换全角字符。 */
export function sanitizeOtpInput(raw: string, numericOnly: boolean): string {
  const normalized = raw.replace(/[\uff10-\uff5a]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
  const pickSix = (source: string) => {
    const tokens = source.split(/[^0-9A-Za-z]+/).filter((part) => part.length === 6)
    return tokens.find((part) => /\d/.test(part)) ?? ''
  }
  const extracted = normalized.trim().length > 6
    ? pickSix(normalized) || pickSix(normalized.replace(/[\s-]+/g, ''))
    : ''
  const pattern = numericOnly ? /\D/g : /[^0-9A-Za-z]/g
  return (extracted || normalized).replace(pattern, '').slice(0, 6)
}

export function isImeComposing(event: {
  readonly keyCode?: number
  readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number }
}): boolean {
  return Boolean(event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229 || event.keyCode === 229)
}

/** 构造已保存密码展示文本长度之外的虚构草稿圆点，仅作界面预览占位，绝不存真实密码。 */
export function createDraftDots(count: number): string {
  if (count <= 0) return ''
  return '\u2022'.repeat(count)
}

export function computeRemainingCooldownSeconds(deadlineMs: number | null, nowMs: number): number {
  if (deadlineMs === null || deadlineMs <= nowMs) return 0
  return Math.ceil((deadlineMs - nowMs) / 1000)
}

export function resolveEffectiveMode(site: LoginSite, codeLoginEnabled: boolean, requestedMode: LoginAuthMode): LoginAuthMode {
  if (site === 'legacy') return 'pwd'
  if (!codeLoginEnabled && requestedMode === 'code') return 'pwd'
  return requestedMode
}

export function resolveEffectiveStep(site: LoginSite, requestedStep: LoginStep): LoginStep {
  if (site === 'legacy') return 'in'
  return requestedStep
}

export function buildPasswordMismatchError(site: LoginSite, codeLoginEnabled: boolean): LoginErrorState {
  if (site === 'legacy') {
    return { message: '账号或密码错误', field: 'pwd' }
  }
  const action: LoginErrorAction = codeLoginEnabled
    ? { label: '使用验证码登录', kind: 'switch-to-code' }
    : { label: '找回密码', kind: 'forgot-password' }
  return { message: '账号或密码错误', field: 'pwd', action }
}

export function buildLegacyTwoFactorError(): LoginErrorState {
  return {
    message: '该账号已开启两步验证，暂不支持软件内输入',
    field: 'pwd',
    highlightBox: false,
    action: { label: '去官网登录', kind: 'open-website', external: true },
  }
}

export interface LocalSubmitEvaluation {
  readonly valid: boolean
  readonly result?: LoginActionResult
  readonly normalizedIdentifier: string
}

/**
 * 在提交到宿主前只做本地格式校验，绝不伪造成功或推进步骤；
 * 示例演示流程由预览层回调单独提供。
 */
export function evaluateLocalLoginSubmit(
  payload: LoginSubmitPayload,
  options: {
    readonly codeLoginEnabled: boolean
    readonly savedPasswordActive: boolean
    readonly resetLinkDraft?: string
    readonly passwordMinLength?: number
    readonly passwordMaxLength?: number
  },
): LocalSubmitEvaluation {
  const { site, step, mode, password, code, username, resetToken, backupCode } = payload
  const identifier = normalizeEmailInput(payload.identifier)
  const bounds = resolvePasswordLengthBounds(options.passwordMinLength, options.passwordMaxLength)

  if (step === 'in' && mode !== 'pwd') {
    if (!identifier) return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '请输入邮箱', field: 'u' }, focusField: 'u' } }
    if (!isValidEmail(identifier)) return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '邮箱格式不正确', field: 'u' }, focusField: 'u' } }
    return { valid: true, normalizedIdentifier: identifier }
  }

  if (step === 'fp') {
    if (!identifier) return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '请输入邮箱', field: 'u' }, focusField: 'u' } }
    if (!isValidEmail(identifier)) return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '邮箱格式不正确', field: 'u' }, focusField: 'u' } }
    return { valid: true, normalizedIdentifier: identifier }
  }

  if (step === 'in') {
    if (!identifier) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: site === 'legacy' ? '请输入注册邮箱' : '请输入邮箱或用户名', field: 'u' }, focusField: 'u' },
      }
    }
    if (site === 'legacy' && !isValidEmail(identifier)) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: '请使用注册邮箱登录', field: 'u' }, focusField: 'u' },
      }
    }
    if (!options.savedPasswordActive && !password) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: '请输入密码', field: 'pwd' }, focusField: 'pwd' },
      }
    }
    return { valid: true, normalizedIdentifier: identifier }
  }

  if (step === 'bak') {
    if (!backupCode.trim()) {
      return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '请输入备用码', field: 'bk' }, focusField: 'bk' } }
    }
    return { valid: true, normalizedIdentifier: identifier }
  }

  if (step === 'lnk' && !resetToken) {
    return {
      valid: false,
      normalizedIdentifier: identifier,
      result: {
        error: {
          message: options.resetLinkDraft?.trim() ? '未识别到重置链接，请粘贴邮件全文' : '请粘贴邮件中的重置链接',
          field: 'lnk',
        },
        focusField: 'lnk',
      },
    }
  }

  if (step === 'npw' || step === 'lnk') {
    const length = measurePasswordLength(password)
    if (!isPasswordLengthValid(password, bounds.minLength, bounds.maxLength)) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: length ? '' : '请输入新密码', field: 'npw' }, focusField: 'npw' },
      }
    }
    return { valid: true, normalizedIdentifier: identifier }
  }

  if (step === 'new') {
    const trimmedName = username.trim()
    if (!options.codeLoginEnabled && code.length < 6) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: code ? '请输入完整的 6 位验证码' : '请输入验证码', field: 'c6' }, focusField: 'c6' },
      }
    }
    if (!trimmedName) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: '请输入用户名', field: 'nm' }, focusField: 'nm' },
      }
    }
    if (!options.codeLoginEnabled && !isPasswordLengthValid(password, bounds.minLength, bounds.maxLength)) {
      const length = measurePasswordLength(password)
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: length ? '' : '请设置密码', field: 'npw' }, focusField: 'npw' },
      }
    }
    return { valid: true, normalizedIdentifier: identifier }
  }

  if (step === 'code') {
    if (code.length < 6) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: '请输入完整的 6 位验证码', field: 'c6' }, focusField: 'c6' },
      }
    }
    return { valid: true, normalizedIdentifier: identifier }
  }

  return { valid: true, normalizedIdentifier: identifier }
}

export function isEmptyActionResult(result: LoginActionResult | null | undefined): boolean {
  if (!result) return true
  const hasError = Boolean(
    result.error && (result.error.message.trim() || result.error.action || result.error.highlightBox !== false),
  )
  const hasTransitionOrFeedback = Boolean(
    result.nextStep
    || result.nextMode
    || result.hint
    || result.toast?.trim()
    || result.startResendCooldown,
  )
  if (hasError || hasTransitionOrFeedback) return false
  return result.ok !== true
}
