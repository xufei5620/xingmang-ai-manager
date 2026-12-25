import { describe, expect, it } from 'vitest'
import {
  buildLegacyTwoFactorError,
  buildPasswordMismatchError,
  createDraftDots,
  deriveUsernameFromEmail,
  evaluateLocalLoginSubmit,
  extractResetToken,
  isImeComposing,
  isPasswordLengthValid,
  isValidEmail,
  measurePasswordLength,
  normalizeEmailInput,
  resolveEffectiveMode,
  resolveEffectiveStep,
  resolveMailboxLabel,
  sanitizeOtpInput,
  suggestEmailTypo,
} from './login-state'

describe('login-state pure helpers', () => {
  it('normalizes fullwidth punctuation and trims emails', () => {
    expect(normalizeEmailInput('  alex＠example。com  ')).toBe('alex@example.com')
    expect(normalizeEmailInput('user﹫163．com')).toBe('user@163.com')
    expect(isValidEmail('alex@example.com')).toBe(true)
    expect(isValidEmail('bad-email')).toBe(false)
  })

  it('suggests corrections for common email domain typos only', () => {
    expect(suggestEmailTypo('alex@gmial.com')).toBe('alex@gmail.com')
    expect(suggestEmailTypo('test@qq.cn')).toBe('test@qq.com')
    expect(suggestEmailTypo('test@outlok.com')).toBe('test@outlook.com')
    expect(suggestEmailTypo('alex@gmail.com')).toBe('')
    expect(suggestEmailTypo('@gmial.com')).toBe('')
  })

  it('formats mailbox action labels with proper spacing before ASCII names', () => {
    expect(resolveMailboxLabel('a@qq.com')).toBe('打开 QQ 邮箱')
    expect(resolveMailboxLabel('a@gmail.com')).toBe('打开 Gmail')
    expect(resolveMailboxLabel('a@163.com')).toBe('打开163 邮箱')
    expect(resolveMailboxLabel('a@example.com')).toBe('打开邮箱')
  })

  it('measures Unicode code-point password lengths between 8 and 20', () => {
    expect(measurePasswordLength('1234567')).toBe(7)
    expect(isPasswordLengthValid('1234567')).toBe(false)
    expect(isPasswordLengthValid('12345678')).toBe(true)
    expect(isPasswordLengthValid('a'.repeat(20))).toBe(true)
    expect(isPasswordLengthValid('a'.repeat(21))).toBe(false)
    expect(measurePasswordLength('😀'.repeat(8))).toBe(8)
    expect(isPasswordLengthValid('😀'.repeat(8))).toBe(true)
  })

  it('extracts reset tokens from full emails and strips zero-width characters', () => {
    expect(extractResetToken('https://example.com/user/reset?token=9f2c4be1a07d4c8e')).toBe('9f2c4be1a07d4c8e')
    expect(extractResetToken('请打开 https://example.com/reset?a=1&amp;token=abcd\u200b1234 完成重置')).toBe('abcd1234')
    expect(extractResetToken('重置码：0123456789abcdef0123456789abcdef 请勿泄露')).toBe('0123456789abcdef0123456789abcdef')
    expect(extractResetToken('这是一段无关文本')).toBe('')
  })

  it('extracts 6-character OTP codes from pasted notification messages and respects numericOnly for 2FA', () => {
    expect(sanitizeOtpInput('【星芒 AI】您的验证码是 3FA92C，5 分钟内有效。', false)).toBe('3FA92C')
    expect(sanitizeOtpInput('１２３-４５６', true)).toBe('123456')
    expect(sanitizeOtpInput('3fa92c', true)).toBe('392')
    expect(sanitizeOtpInput('12345678', true)).toBe('123456')
  })

  it('detects IME composition across nativeEvent.isComposing and keyCode 229', () => {
    expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true)
    expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true)
    expect(isImeComposing({ keyCode: 229 })).toBe(true)
    expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false)
  })

  it('isolates xingmang and legacy sites and hides code login unless explicitly enabled', () => {
    expect(resolveEffectiveMode('legacy', true, 'code')).toBe('pwd')
    expect(resolveEffectiveMode('legacy', true, 'reg')).toBe('pwd')
    expect(resolveEffectiveStep('legacy', 'new')).toBe('in')
    expect(resolveEffectiveMode('xingmang', false, 'code')).toBe('pwd')
    expect(resolveEffectiveMode('xingmang', true, 'code')).toBe('code')

    const legacyMismatch = buildPasswordMismatchError('legacy', true)
    expect(legacyMismatch.message).toBe('账号或密码错误')
    expect(legacyMismatch.action).toBeUndefined()

    const xingmangMismatch = buildPasswordMismatchError('xingmang', false)
    expect(xingmangMismatch.action).toEqual({ label: '找回密码', kind: 'forgot-password' })

    const xingmangCodeMismatch = buildPasswordMismatchError('xingmang', true)
    expect(xingmangCodeMismatch.action).toEqual({ label: '使用验证码登录', kind: 'switch-to-code' })

    const legacy2fa = buildLegacyTwoFactorError()
    expect(legacy2fa.field).toBe('pwd')
    expect(legacy2fa.highlightBox).toBe(false)
    expect(legacy2fa.message).not.toContain('星芒')
    expect(legacy2fa.action).toEqual({ label: '去官网登录', kind: 'open-website', external: true })
  })

  it('evaluates local submit validation and multi-step transitions cleanly', () => {
    expect(deriveUsernameFromEmail('xiaoman@example.com')).toBe('xiaoman')
    expect(createDraftDots(4)).toBe('••••')

    const registered = evaluateLocalLoginSubmit(
      {
        site: 'xingmang',
        step: 'in',
        mode: 'reg',
        identifier: 'alex@example.com',
        password: '',
        code: '',
        username: '',
        inviteCode: '',
        backupCode: '',
        resetToken: '',
        rememberPassword: true,
      },
      { codeLoginEnabled: false, savedPasswordActive: false, knownAccountEmails: ['alex@example.com'] },
    )
    expect(registered.valid).toBe(true)
    expect(registered.result?.nextMode).toBe('pwd')
    expect(registered.result?.hint?.message).toBe('该邮箱已注册，请输入密码登录')

    const legacyInvalidEmail = evaluateLocalLoginSubmit(
      {
        site: 'legacy',
        step: 'in',
        mode: 'pwd',
        identifier: 'not-an-email',
        password: 'password123',
        code: '',
        username: '',
        inviteCode: '',
        backupCode: '',
        resetToken: '',
        rememberPassword: true,
      },
      { codeLoginEnabled: false, savedPasswordActive: false },
    )
    expect(legacyInvalidEmail.valid).toBe(false)
    expect(legacyInvalidEmail.result?.error?.message).toBe('请使用注册邮箱登录')

    const savedLoginOk = evaluateLocalLoginSubmit(
      {
        site: 'xingmang',
        step: 'in',
        mode: 'pwd',
        identifier: 'alex@example.com',
        password: '',
        code: '',
        username: '',
        inviteCode: '',
        backupCode: '',
        resetToken: '',
        rememberPassword: true,
      },
      { codeLoginEnabled: false, savedPasswordActive: true },
    )
    expect(savedLoginOk.valid).toBe(true)
    expect(savedLoginOk.result?.ok).toBe(true)
  })
})
