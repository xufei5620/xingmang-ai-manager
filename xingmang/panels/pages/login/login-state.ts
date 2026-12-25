import type {
  LoginActionResult,
  LoginAuthMode,
  LoginErrorAction,
  LoginErrorState,
  LoginLegalDocument,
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

export const defaultLegalDocuments: ReadonlyArray<LoginLegalDocument> = [
  {
    id: 'terms',
    title: '用户协议',
    updatedLabel: '更新日期：2026 年 12 月 22 日',
    sections: [
      { heading: '一、服务内容', body: '星芒 AI 提供 AI 工具的安装、配置、对话与创作服务。部分功能由第三方服务商提供，使用时还需遵守其条款。' },
      { heading: '二、账号', body: '请妥善保管账号与密码。发现异常登录时，请立即修改密码并联系客服。' },
      { heading: '三、充值与扣费', body: '余额按实际用量扣减，订阅按月计费。扣费记录可在用量明细中查看。' },
      { heading: '四、使用规范', body: '不得使用本服务生成违法内容，或从事侵犯他人权益的活动。' },
      { heading: '五、生成内容', body: 'AI 生成的内容可能存在错误，用于正式场合前请自行核对。' },
    ],
  },
  {
    id: 'privacy',
    title: '隐私政策',
    updatedLabel: '更新日期：2026 年 12 月 22 日',
    sections: [
      { heading: '一、收集的信息', body: '账号信息、订单记录与服务所需的请求记录。对话与文件保存在本机。' },
      { heading: '二、信息的使用', body: '用于提供服务、计费、排查故障与保障账号安全。' },
      { heading: '三、第三方服务', body: '对话内容会发送至所选 AI 的服务商用于生成回复。' },
      { heading: '四、保存与删除', body: '可随时在设置中清理本机数据，或注销账号。' },
    ],
  },
]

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

export function measurePasswordLength(value: string): number {
  return [...value].length
}

export function isPasswordLengthValid(value: string): boolean {
  const length = measurePasswordLength(value)
  return length >= 8 && length <= 20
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
 * 在提交到宿主前先完成本地格式校验；如果未提供外部提交处理器，
 * 也由此产生纯交互流程的本地演示结果，使键盘能完整走完登录、注册与找回密码。
 */
export function evaluateLocalLoginSubmit(
  payload: LoginSubmitPayload,
  options: {
    readonly codeLoginEnabled: boolean
    readonly savedPasswordActive: boolean
    readonly resetLinkDraft?: string
    readonly knownAccountEmails?: ReadonlyArray<string>
  },
): LocalSubmitEvaluation {
  const { site, step, mode, password, code, username, resetToken, backupCode } = payload
  const identifier = normalizeEmailInput(payload.identifier)

  if (step === 'in' && mode !== 'pwd') {
    if (!identifier) return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '请输入邮箱', field: 'u' }, focusField: 'u' } }
    if (!isValidEmail(identifier)) return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '邮箱格式不正确', field: 'u' }, focusField: 'u' } }
    if (mode === 'reg' && options.knownAccountEmails?.includes(identifier)) {
      return {
        valid: true,
        normalizedIdentifier: identifier,
        result: {
          nextMode: 'pwd',
          hint: { kind: 'registered', message: '该邮箱已注册，请输入密码登录' },
          error: null,
          focusField: 'pwd',
        },
      }
    }
    if (mode === 'reg' && !options.codeLoginEnabled) {
      return {
        valid: true,
        normalizedIdentifier: identifier,
        result: { nextStep: 'new', error: null, startResendCooldown: true, focusField: 'c6' },
      }
    }
    return {
      valid: true,
      normalizedIdentifier: identifier,
      result: { nextStep: 'code', codePurpose: '', error: null, startResendCooldown: true, focusField: 'c6' },
    }
  }

  if (step === 'fp') {
    if (!identifier) return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '请输入邮箱', field: 'u' }, focusField: 'u' } }
    if (!isValidEmail(identifier)) return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '邮箱格式不正确', field: 'u' }, focusField: 'u' } }
    if (!options.codeLoginEnabled) {
      return {
        valid: true,
        normalizedIdentifier: identifier,
        result: { nextStep: 'lnk', error: null, startResendCooldown: true, focusField: 'lnk' },
      }
    }
    return {
      valid: true,
      normalizedIdentifier: identifier,
      result: { nextStep: 'code', codePurpose: 'fp', error: null, startResendCooldown: true, focusField: 'c6' },
    }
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
    if (!options.savedPasswordActive && measurePasswordLength(password) < 8) {
      return {
        valid: true,
        normalizedIdentifier: identifier,
        result: {
          error: buildPasswordMismatchError(site, options.codeLoginEnabled),
          clearSavedPassword: true,
          focusField: 'pwd',
        },
      }
    }
    return { valid: true, normalizedIdentifier: identifier, result: { ok: true, toast: '欢迎回来' } }
  }

  if (step === 'bak') {
    if (!backupCode.trim()) {
      return { valid: false, normalizedIdentifier: identifier, result: { error: { message: '请输入备用码', field: 'bk' }, focusField: 'bk' } }
    }
    return { valid: true, normalizedIdentifier: identifier, result: { ok: true, toast: '欢迎回来' } }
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
    if (!isPasswordLengthValid(password)) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: length ? '' : '请输入新密码', field: 'npw' }, focusField: 'npw' },
      }
    }
    return { valid: true, normalizedIdentifier: identifier, result: { ok: true, toast: '密码已重置' } }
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
    if (!options.codeLoginEnabled && !isPasswordLengthValid(password)) {
      const length = measurePasswordLength(password)
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: length ? '' : '请设置密码', field: 'npw' }, focusField: 'npw' },
      }
    }
    if (!options.codeLoginEnabled && code === '000000') {
      return {
        valid: true,
        normalizedIdentifier: identifier,
        result: { error: { message: '验证码错误，请使用最新邮件中的验证码', field: 'c6' }, focusField: 'c6' },
      }
    }
    return { valid: true, normalizedIdentifier: identifier, result: { ok: true, toast: '注册成功' } }
  }

  if (step === 'code') {
    if (code.length < 6) {
      return {
        valid: false,
        normalizedIdentifier: identifier,
        result: { error: { message: '请输入完整的 6 位验证码', field: 'c6' }, focusField: 'c6' },
      }
    }
    if (code === '000000') {
      return {
        valid: true,
        normalizedIdentifier: identifier,
        result: { error: { message: '验证码错误，请使用最新邮件中的验证码', field: 'c6' }, focusField: 'c6' },
      }
    }
    return { valid: true, normalizedIdentifier: identifier, result: { ok: true, toast: '欢迎回来' } }
  }

  return { valid: true, normalizedIdentifier: identifier }
}
