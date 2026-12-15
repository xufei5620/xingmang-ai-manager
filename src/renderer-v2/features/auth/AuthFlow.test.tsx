import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AuthFlow, type AuthFlowProps } from './AuthFlow'
import { OtpCodeInput, extractPastedOtpCode, mergeOtpInput, otpActiveSlotIndex, otpSlotCharacters, sanitizeOtpCode } from './OtpCodeInput'
import { createAuthApi, type AuthBridge } from './api'
import { sessionOnlyLoginNotice } from '../app/remembered-login'
import { parseTwoFactorCode } from './state'

// renderToStaticMarkup 不跑 effect，桥上的方法一个都不会被调到。
const api = createAuthApi({} as unknown as AuthBridge)

function render(sessionOnly?: boolean, overrides: Partial<AuthFlowProps> = {}): string {
  return renderToStaticMarkup(<AuthFlow api={api} sessionOnly={sessionOnly} onAuthenticated={() => undefined} onClose={() => undefined} {...overrides} />)
}

/** 某个 data-testid 所在的那个标签（开头那一段），用来看它挂在哪颗按钮上、带不带 disabled。 */
function tagOf(markup: string, testId: string): string {
  return markup.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? ''
}

describe('renderer-v2 login form remember-password', () => {
  it('offers remember-password where the login can be kept', () => {
    const markup = render()
    expect(markup).toContain('data-testid="login-remember"')
    expect(tagOf(markup, 'login-remember')).toContain('class="xm-checkbox"')
    expect(tagOf(markup, 'auth-agree')).toContain('class="xm-checkbox"')
    expect(markup).not.toContain('login-session-only')
  })

  it('says the login is only kept for this run instead of offering a checkbox that cannot save', () => {
    const markup = render(true)
    expect(markup).not.toContain('login-remember')
    expect(markup).toContain('data-testid="login-session-only"')
    expect(markup).toContain(sessionOnlyLoginNotice)
    expect(sessionOnlyLoginNotice).not.toMatch(/密钥环|凭据服务|钥匙串|safeStorage|keyring/i)
  })
})

describe('renderer-v2 account dialogs in the v4 layout', () => {
  it('lays out the login like v4: no subtitle, the close button carries cancel, forgot sits beside remember', () => {
    const markup = render(false, { connectionSettings: () => null })
    expect(markup).toMatch(/<h2 id="[^"]+">登录星芒账号<\/h2>/)
    expect(markup).not.toContain('xm-dialog-sub')
    expect(tagOf(markup, 'login-cancel')).toContain('data-modal-close="true"')
    expect(markup).toMatch(/class="auth-remember-row">.*data-testid="login-remember".*data-testid="login-forgot"[^>]*>找回密码</)
    expect(markup).toContain('placeholder="注册时填写的用户名或邮箱"')
    expect(markup).toMatch(/我已阅读并同意<\/label><button[^>]*data-testid="auth-terms"[^>]*>《用户协议》<\/button>和<button[^>]*data-testid="auth-privacy"[^>]*>《隐私政策》</)
    expect(markup).toMatch(/class="auth-foot"><button[^>]*data-testid="login-submit"[^>]*><span>登录<\/span><\/button><div class="auth-alt">/)
    expect(markup).toMatch(/没有账号？<button[^>]*data-testid="login-register"[^>]*>注册新账号</)
    expect(markup).toContain('data-testid="auth-connection-settings"')
  })

  // 两套包互不提对方、互不引导（yoyo 2026-12-04：「星芒站点不要再有历史站的任何信息」「历史站也不用引导星芒站」）。
  it('takes only the main account in the main package and never mentions the history account (yoyo 2026-12-04)', () => {
    for (const markup of [render(), render(false, { initialMode: 'recovery' }), render(false, { initialMode: 'register' })]) {
      expect(markup).not.toContain('账号来源')
      expect(markup).not.toContain('历史')
      expect(markup).not.toContain('专用版')
      expect(markup).not.toContain('auth-other-download')
    }
  })

  it('takes only the history account in the history package and offers no sign-up there', () => {
    const markup = render(false, { packageSite: 'api' })
    expect(markup).toMatch(/<h2 id="[^"]+">登录历史账号<\/h2>/)
    expect(markup).toContain('注册邮箱')
    expect(markup).not.toContain('账号来源')
    expect(markup).not.toContain('login-register')
    expect(markup).not.toContain('注册新账号')
    for (const page of [markup, render(false, { packageSite: 'api', initialMode: 'recovery' })]) {
      expect(page).not.toContain('星芒账号')
      expect(page).not.toContain('专用版')
      expect(page).not.toContain('auth-other-download')
    }
  })

  it('lands a sign-up request on the login in the history package, which cannot register', () => {
    const markup = render(false, { packageSite: 'api', initialMode: 'register' })
    expect(markup).toContain('data-testid="login-dialog"')
    expect(markup).not.toContain('register-dialog')
    expect(markup).not.toContain('注册历史账号')
    expect(markup).not.toContain('注册星芒账号')
  })

  it('names the sign-up after what it does and points the waiting button at its new name', () => {
    const markup = render(false, { initialMode: 'register' })
    expect(markup).toContain('注册星芒账号')
    expect(tagOf(markup, 'register-cancel')).toContain('data-modal-close="true"')
    expect(markup).toMatch(/data-testid="register-submit"[^>]*>.*注册并登录</)
    // While the account service is still being read, the top line already says so; no second line above the button.
    expect(markup).toContain('正在准备注册…')
    expect(markup).not.toContain('register-submit-hint')
    expect(markup).toContain('placeholder="最多 20 位"')
    // One password box with its own show/hide eye; no second box to type it again (D49).
    expect(markup).toContain('data-testid="register-password"')
    expect(markup).not.toContain('register-password-confirm')
    expect(markup).not.toContain('placeholder="再次输入"')
    // The agreement prompt only appears once 注册并登录 is pressed without the box ticked.
    expect(markup).not.toContain('register-agree-prompt')
    expect(markup).toMatch(/已有账号？<button[^>]*data-testid="register-login"[^>]*>前往登录</)
  })

  it('leaves the sign-up password box without a length cap so a long paste is refused rather than silently cut (F1)', () => {
    const markup = render(false, { initialMode: 'register' })
    expect(tagOf(markup, 'register-password')).not.toMatch(/maxlength/i)
    // The username box may still stop at 20: a cut there stays visible on screen.
    expect(tagOf(markup, 'register-user')).toMatch(/maxlength="20"/i)
  })

  it('starts password recovery with a bar stepper and a way back to login', () => {
    const markup = render(false, { initialMode: 'recovery' })
    expect(markup).toContain('找回星芒账号密码')
    expect(markup).toMatch(/<ol class="auth-stepper"[^>]*><li aria-current="step"[^>]*><i aria-hidden="true"><\/i><span>填写邮箱<\/span>/)
    expect(markup).toContain('请填写注册邮箱，系统将发送包含重置码的邮件。')
    expect(markup).toMatch(/<span>填写邮箱<\/span>.*<span>输入重置码<\/span>.*<span>设置新密码<\/span>/)
    expect(markup).toMatch(/data-testid="forgot-send"[^>]*>.*发送重置邮件</)
    expect(markup).toMatch(/已想起密码？<button[^>]*data-testid="forgot-back-login"[^>]*>返回登录</)
    // The history set's website and support sentence never shows in this set.
    expect(markup).not.toContain('历史账号')
    expect(markup).not.toContain('forgot-help')
  })

  it('sends a history account to its website with the shorter wording', () => {
    const markup = render(false, { initialMode: 'recovery', packageSite: 'api' })
    expect(markup).toContain('历史账号需前往官网找回密码。如无法找回，请')
    expect(markup).not.toContain('官网客服')
    // 「联系客服」opens the in-app support when the host offers it, and stays plain text otherwise.
    expect(markup).toContain('如无法找回，请联系客服。')
    expect(render(false, { initialMode: 'recovery', packageSite: 'api', onHelp: () => undefined })).toMatch(/如无法找回，请<button[^>]*data-testid="forgot-help"[^>]*>联系客服<\/button>。/)
    expect(markup).toContain('data-testid="forgot-open-website"')
    expect(markup).toContain('data-testid="forgot-back-login"')
  })
})

describe('renderer-v2 alphanumeric 6-slot OTP input (#2334 F8)', () => {
  it('cleans full-width characters and whitespace while keeping letters and digits intact', () => {
    expect(sanitizeOtpCode(' ３ＦＡ 9C1 ')).toBe('3fa9c1')
    expect(sanitizeOtpCode('K8m 2X9')).toBe('K8m2X9')
    expect(sanitizeOtpCode('a1b2c3d4')).toBe('a1b2c3')
    expect(otpSlotCharacters('3fa')).toEqual(['3', 'f', 'a', '', '', ''])
    expect(otpActiveSlotIndex('3fa', 1)).toBe(1)
    expect(otpActiveSlotIndex('3fa', null)).toBe(3)
    expect(otpActiveSlotIndex('3fa9c1', 6)).toBe(5)
  })

  it('overwrites the slot under the caret once all six are filled instead of pushing the last one out', () => {
    expect(mergeOtpInput('3fa9c1', '3efa9c1', 2)).toEqual({ value: '3ea9c1', caret: 2 })
    expect(mergeOtpInput('3fa9c1', '3fa9c1x', 7)).toEqual({ value: '3fa9c1', caret: 6 })
    expect(mergeOtpInput('3fa9c1', 'xy3fa9c1', 2)).toEqual({ value: 'xya9c1', caret: 2 })
    // Not full yet: a missed character can still be inserted.
    expect(mergeOtpInput('3fa9c', '3efa9c', 2)).toEqual({ value: '3efa9c', caret: 2 })
    expect(mergeOtpInput('3f', '3f a', 4)).toEqual({ value: '3fa', caret: 3 })
    expect(mergeOtpInput('', ' ３ＦＡ 9C1 ', 10)).toEqual({ value: '3fa9c1', caret: 6 })
  })

  it('pulls the code out of a pasted sentence and leaves short fragments to normal typing', () => {
    expect(extractPastedOtpCode('验证码：3fa9c1，10 分钟内有效')).toBe('3fa9c1')
    expect(extractPastedOtpCode('Please enter 123456 to continue')).toBe('123456')
    expect(extractPastedOtpCode('您的验证码为 ３ＦＡ 9C1')).toBe('3fa9c1')
    expect(extractPastedOtpCode('123 456')).toBe('123456')
    expect(extractPastedOtpCode('K8m2X9')).toBe('K8m2X9')
    expect(extractPastedOtpCode('3fa')).toBeNull()
    expect(extractPastedOtpCode('a1b2c3d4')).toBeNull()
  })

  it('drops the dash an authenticator or password manager copies into the middle of the code', () => {
    expect(extractPastedOtpCode('123-456')).toBe('123456')
    expect(extractPastedOtpCode('验证码：123-456，10 分钟内有效')).toBe('123456')
    expect(mergeOtpInput('', '123-456', 7)).toEqual({ value: '123456', caret: 6 })
    expect(mergeOtpInput('', '１２３－４５６', 7)).toEqual({ value: '123456', caret: 6 })
    expect(sanitizeOtpCode('123-456')).toBe('123456')
    expect(parseTwoFactorCode(mergeOtpInput('', '123-456', 7).value, false)).toEqual({ ok: true, code: '123456' })
  })

  it('renders 6 visual character slots with invalid state and alert feedback SSR-safely', () => {
    const html = renderToStaticMarkup(
      <OtpCodeInput
        id="register-code"
        label="验证码"
        value="3fa9"
        onChange={() => undefined}
        error="验证码已过期，请重新获取"
      />,
    )
    expect(html).toContain('data-testid="register-code-otp"')
    expect(html).toContain('data-invalid="true"')
    expect(html).toContain('data-testid="register-code"')
    expect(html.match(/data-slot-index="/g)).toHaveLength(6)
    expect(html).toContain('role="alert"')
    expect(html).toContain('验证码已过期，请重新获取')
  })
})
