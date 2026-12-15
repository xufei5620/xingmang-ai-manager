import { describe, expect, it } from 'vitest'
import { networkFailureMessages, proxyAuthRequiredMessage } from '../../../../electron/network-failure'
import { passwordChangeUnconfirmedMessage } from '../../../../electron/password-change-unconfirmed'
import { authDiskFullMessage, authErrorMessage, authFailure, authOfflineMessage, authUnreachableMessage, isTwoFactorChallenge, isTwoFactorExpired, macKeychainRefusedMessage, normalizeEmail, normalizeLoginAccount, parseInviteCode, passwordChangeOutcomeUnknown, parseRecoveryCode, parseTwoFactorCode, registrationOfflineMessage, registrationStatusFailure, registrationUnreachableMessage, remainingCooldown, requiresBrowserAuthentication, sessionMatchesLogin, suggestEmailCorrection, usernameFromEmail, validateNewPassword, validateRegistration, verificationMailboxMissingMessage, verificationMailNotSentMessage, verificationNotSentMessage, type RegistrationDraft } from './state'
import { guideOfficialLoginRequired, guideOfficialLoginUnknown, resolveGuideReadiness } from './StartGuide'

describe('v2 two-step verification', () => {
  it('recognises the challenge and expiry that come back through IPC', () => {
    const challenge = new Error("Error invoking remote method 'account:login': Error: 此账号需要双重验证，请先完成验证")
    expect(isTwoFactorChallenge(challenge)).toBe(true)
    expect(isTwoFactorChallenge(new Error('此账号需要双重验证，请先在官方网站完成验证'))).toBe(false)
    expect(isTwoFactorExpired(new Error('Error: 验证已超时，请重新输入密码登录'))).toBe(true)
    // A challenge the client cannot finish still points to the website.
    expect(requiresBrowserAuthentication(new Error('此账号需要双重验证，客户端暂不支持这种验证方式'))).toBe(true)
  })
  it('tidies authenticator digits but passes a backup code through', () => {
    expect(parseTwoFactorCode(' 123 456 ', false)).toEqual({ ok: true, code: '123456' })
    expect(parseTwoFactorCode('１２３４５６', false)).toEqual({ ok: true, code: '123456' })
    expect(parseTwoFactorCode('12345', false)).toEqual({ ok: false, error: '请输入验证器里的 6 位数字' })
    expect(parseTwoFactorCode('', false)).toEqual({ ok: false, error: '请输入验证器里的 6 位数字' })
    expect(parseTwoFactorCode(' abcd-efgh ', true)).toEqual({ ok: true, code: 'abcd-efgh' })
    expect(parseTwoFactorCode('  ', true).ok).toBe(false)
  })
  it('shows the second-step failures as written instead of the broad code and rate-limit wording', () => {
    for (const text of ['验证码错误或已过期，请输入验证器中的最新验证码后重试', '尝试过于频繁，请稍后重试', '验证已超时，请重新输入密码登录']) {
      expect(authErrorMessage(new Error(`Error: ${text}`), '两步验证')).toBe(text)
    }
  })
})

describe('v2 auth recovery boundaries', () => {
  it('extracts only a single nonblank HTTP reset token without opening the link', () => {
    expect(parseRecoveryCode(' https://example.test/reset?email=a%40example.test&token=abc%2B123 ')).toEqual({ ok: true, token: 'abc+123', source: 'link' })
    expect(parseRecoveryCode('opaque-reset-code')).toEqual({ ok: true, token: 'opaque-reset-code', source: 'code' })
    for (const value of ['', 'abc def', 'abc\ndef', 'javascript:alert(1)', 'file:///token', 'https://example.test/reset', 'https://example.test/?token=', 'https://example.test/?token=one&token=two', 'https://example.test/?token=%20']) expect(parseRecoveryCode(value).ok).toBe(false)
  })
  it('does not expire a cooldown early after a delayed render', () => {
    expect(remainingCooldown(60_000, 0)).toBe(60)
    expect(remainingCooldown(60_000, 1001)).toBe(59)
    expect(remainingCooldown(60_000, 59_999)).toBe(1)
    expect(remainingCooldown(60_000, 80_000)).toBe(0)
  })
  it('does not accept another account source in a recovery link', () => {
    expect(parseRecoveryCode('https://xm.solov.cc/reset?token=valid', 'https://xm.solov.cc')).toMatchObject({ ok: true, token: 'valid' })
    for (const url of ['https://api.solov.cc/reset?token=valid', 'http://xm.solov.cc/reset?token=valid', 'https://xm.solov.cc.evil.test/reset?token=valid']) {
      expect(parseRecoveryCode(url, 'https://xm.solov.cc')).toEqual({ ok: false, error: '重置链接不属于所选账号来源，请使用该账号的重置邮件' })
    }
  })
  it('honors the actual verification capability while preserving independent username and email', () => {
    const draft: RegistrationDraft = { username: 'test-user', email: 'a@example.test', password: 'long-password', code: '', invite: '', agreed: true }
    expect(validateRegistration(draft, false)).toEqual({})
    expect(validateRegistration(draft, true).code).toBe('请填写邮件中的验证码')
    expect(validateRegistration(draft, true, false).code).toBe('请先点「获取验证码」，再填写邮件中的验证码')
    // The agreement is asked in its own prompt once everything else is right (D49), not as a field error.
    expect(validateRegistration({ ...draft, agreed: false }, false)).toEqual({})
    expect(validateRegistration({ ...draft, username: '', email: '' }, false)).toHaveProperty('username')
    expect(validateRegistration({ ...draft, username: '', email: '' }, false)).toHaveProperty('email')
    expect(validateRegistration({ ...draft, password: 'a'.repeat(21) }, false)).toEqual({ password: '密码不能超过 20 位' })
    expect(validateRegistration({ ...draft, password: 'a'.repeat(7) }, false)).toEqual({ password: '密码至少 8 位' })
  })
  it('accepts every username the account server accepts and only caps its length', () => {
    const draft: RegistrationDraft = { username: 'ab', email: 'a@example.test', password: 'long-password', code: '', invite: '', agreed: true }
    expect(validateRegistration(draft, false)).toEqual({})
    expect(validateRegistration({ ...draft, username: 'a' }, false)).toEqual({})
    expect(validateRegistration({ ...draft, username: 'a'.repeat(20) }, false)).toEqual({})
    expect(validateRegistration({ ...draft, username: 'a'.repeat(21) }, false)).toEqual({ username: '用户名不能超过 20 位' })
    expect(validateRegistration({ ...draft, username: '   ' }, false)).toEqual({ username: '请填写用户名' })
  })
  it('derives a username the account server accepts from the mailbox name', () => {
    expect(usernameFromEmail('12345678@qq.com')).toBe('12345678')
    expect(usernameFromEmail('  Person.Name+tag@example.test ')).toBe('Person.Name+tag')
    expect(usernameFromEmail('still-typing')).toBe('still-typing')
    expect(usernameFromEmail('')).toBe('')
    expect(usernameFromEmail('@example.test')).toBe('')
    expect(usernameFromEmail(`${'a'.repeat(30)}@example.test`)).toBe('a'.repeat(20))
    // Cut by character, not UTF-16 unit, so an emoji is never split in half.
    const derived = usernameFromEmail(`${'a'.repeat(19)}😀😀@example.test`)
    expect(derived).toBe(`${'a'.repeat(19)}😀`)
    const draft: RegistrationDraft = { username: derived, email: 'a@example.test', password: 'long-password', code: '', invite: '', agreed: true }
    expect(validateRegistration(draft, false)).toEqual({})
  })
  it('reads an invitation code out of a poster link that carries no scheme', () => {
    expect(parseInviteCode('example.test/sign-up?aff=6B4j')).toBe('6B4j')
    expect(parseInviteCode('aff=6B4j')).toBe('6B4j')
    expect(parseInviteCode('example.test/sign-up')).toBe('')
    const draft: RegistrationDraft = { username: 'test-user', email: 'a@example.test', password: 'long-password', code: '', invite: 'example.test/sign-up?aff=6B4j', agreed: true }
    expect(validateRegistration(draft, false)).toEqual({})
    expect(validateRegistration({ ...draft, invite: 'example.test/sign-up' }, false)).toEqual({ invite: '邀请链接中没有邀请码，请检查后重试' })
    expect(validateRegistration({ ...draft, invite: 'a'.repeat(33) }, false)).toEqual({ invite: '邀请码不能超过 32 位' })
    expect(validateRegistration({ ...draft, invite: 'a'.repeat(32) }, false)).toEqual({})
  })
  it('accepts common and custom-domain mailboxes instead of restricting registration to QQ', () => {
    for (const email of ['person@qq.com', 'person@163.com', 'person@gmail.com', 'person@mail.example.org']) {
      expect(validateRegistration({
        username: 'test-user',
        email,
        password: 'long-password',
        code: '',
        invite: '',
        agreed: true,
      }, false)).toEqual({})
    }
    expect(validateRegistration({
      username: 'test-user',
      email: 'person@localhost',
      password: 'long-password',
      code: '',
      invite: '',
      agreed: true,
    }, false)).toHaveProperty('email')
  })
  it('extracts an invitation code and rejects invitation links without one', () => {
    expect(parseInviteCode('https://example.test/register?aff=abc%2B1')).toBe('abc+1')
    expect(parseInviteCode('native-code')).toBe('native-code')
    expect(parseInviteCode('https://example.test/no-invitation')).toBe('')
  })
  it('does not expose raw server error text to the interface', () => {
    expect(authErrorMessage(new Error('GET https://example.test 500 internal stack trace'), '登录')).toBe('登录失败，已保留输入内容，请稍后重试')
    expect(authErrorMessage(new Error('ETIMEDOUT'), '登录')).toBe(authUnreachableMessage)
    expect(authErrorMessage(new Error('TWO_FACTOR_REQUIRED'), '登录')).toContain('双重验证')
    expect(authErrorMessage(new Error('此账号需要双重验证，请先完成验证'), '登录')).toContain('请前往账号官网登录')
  })
  // 校园网那位用户看到的就是这句兜底文案：真实原因是域名解析不了 / 证书被替换 /
  // 门户认证没做，界面却只说「请稍后重试」，于是他一遍遍重输密码。
  it('keeps the reason the main process worked out for a restricted network', () => {
    for (const reason of Object.keys(networkFailureMessages) as (keyof typeof networkFailureMessages)[]) {
      if (reason === 'offline' || reason === 'timeout' || reason === 'refused') continue
      const wrapped = `Error invoking remote method 'account:login': Error: ${networkFailureMessages[reason]}（账号登录请求失败）`
      expect(authFailure(new Error(wrapped), '登录')).toEqual({ message: networkFailureMessages[reason], kind: 'network' })
    }
  })
  // D32：代理要账号密码时登录框也说单子上那句，不再叫人去检查代理设置。
  it('says the proxy wants a password when the main process recognized one', () => {
    const wrapped = `Error invoking remote method 'account:login': NewApiNetworkError: ${proxyAuthRequiredMessage}（账号登录请求失败）`
    expect(authFailure(new Error(wrapped), '登录')).toEqual({ message: proxyAuthRequiredMessage, kind: 'network' })
    expect(authFailure(new Error('net::ERR_PROXY_AUTH_UNSUPPORTED'), '登录')).toEqual({ message: proxyAuthRequiredMessage, kind: 'network' })
    expect(authFailure(new Error('net::ERR_PROXY_CONNECTION_FAILED'), '登录')).toEqual({ message: networkFailureMessages.proxy, kind: 'network' })
  })
  // 第二十批 4：没网和连不上要分开说，连不上时提醒最常见的真实原因（加速器 / 翻墙 / 代理），和注册窗读设置同一套说法。
  it('tells a machine without network apart from an unreachable account service', () => {
    const wrap = (text: string) => new Error(`Error invoking remote method 'account:login': Error: ${text}（账号登录请求失败）`)
    expect(authFailure(wrap(networkFailureMessages.offline), '登录')).toEqual({ message: authOfflineMessage, kind: 'offline' })
    expect(authFailure(wrap(networkFailureMessages.timeout), '登录')).toEqual({ message: authUnreachableMessage, kind: 'unreachable' })
    expect(authFailure(wrap(networkFailureMessages.refused), '登录')).toEqual({ message: authUnreachableMessage, kind: 'unreachable' })
    expect(authFailure(new Error('ECONNREFUSED 127.0.0.1:443'), '登录').kind).toBe('unreachable')
    expect(authFailure(wrap(networkFailureMessages.timeout), '登录', false)).toEqual({ message: authOfflineMessage, kind: 'offline' })
    expect(authUnreachableMessage).toContain('加速器')
    for (const text of [authOfflineMessage, authUnreachableMessage, authFailure(new Error('Failed to fetch'), '登录').message]) {
      expect(text).not.toContain('超时')
      expect(text).not.toContain('星芒服务器')
    }
    expect(authFailure(new Error('Failed to fetch'), '登录')).toEqual({ message: '无法连接账号服务，请检查网络后重试。', kind: 'unreachable' })
  })
  it('sorts account-service failures by what the customer can do next', () => {
    expect(authFailure(new Error('Username or password is incorrect'), '登录').kind).toBe('credentials')
    expect(authFailure(new Error('invalid password'), '登录').kind).toBe('credentials')
    expect(authFailure(new Error('Verification code is incorrect'), '创建账号').kind).toBe('code')
    expect(authFailure(new Error('Password reset link is invalid or has expired'), '重置密码').kind).toBe('code')
    expect(authFailure(new Error('Email address is already in use'), '创建账号').kind).toBe('taken')
    expect(authFailure(new Error('User has been banned'), '登录').kind).toBe('support')
    expect(authFailure(new Error('New user registration has been disabled by administrator'), '创建账号').kind).toBe('support')
    expect(authFailure(new Error('登录过于频繁，请稍后重试。'), '登录').kind).toBe('wait')
    expect(authFailure(new Error('Database error, please contact the administrator'), '登录').kind).toBe('unknown')
  })
  it('keeps a plain Chinese reason in the fallback instead of throwing it away', () => {
    expect(authFailure(new Error("Error invoking remote method 'account:login': Error: 账号服务正在升级，请半小时后再来"), '登录')).toEqual({ message: '登录失败：账号服务正在升级，请半小时后再来。', kind: 'unknown' })
    // 带英文字母的多半是地址、堆栈或错误码，客户看不懂，照旧只说没成功。
    expect(authErrorMessage(new Error('服务返回 HTTP 502'), '登录')).toBe('登录失败，已保留输入内容，请稍后重试')
    expect(authErrorMessage(new Error(`账号服务说：${'很长的原因'.repeat(20)}`), '登录')).toBe('登录失败，已保留输入内容，请稍后重试')
  })
  it('peels the IPC wrapper off whichever error class the main process threw', () => {
    // #1073 第9条：剥前缀改用渲染层共用的那一份，这几种主进程类名剥完要和以前一字不差。
    const login = (text: string) => authFailure(new Error(`Error invoking remote method 'account:login': ${text}`), '登录')
    expect(login('RealmAccountError: 账号服务响应格式不兼容')).toEqual({ message: '登录失败：账号服务响应格式不兼容。', kind: 'unknown' })
    expect(login('NewApiSessionChangedError: 账号已切换，本次请求结果已丢弃，请重试')).toEqual({ message: '登录失败：账号已切换，本次请求结果已丢弃，请重试。', kind: 'unknown' })
    expect(login('账号服务正在升级  ')).toEqual({ message: '登录失败：账号服务正在升级。', kind: 'unknown' })
    expect(login('Error: unexpected response')).toEqual({ message: '登录失败，已保留输入内容，请稍后重试', kind: 'unknown' })
    expect(sendCode('550 5.1.1 User unknown')).toEqual({ message: verificationMailboxMissingMessage, kind: 'final' })
    expect(authFailure(new Error("Error invoking remote method 'account:send-verification-code': NewApiAuthenticationError: 421 too many connections"), '发送验证码').kind).toBe('wait')
  })
  it('does not tell a customer choosing a new password that the account or password is wrong for an unrelated failure', () => {
    // #1236：通道名 account:change-password / account:reset-password 里的 password 和主进程兜底句里的「密码」
    // 以前都会落到「账号或密码不正确」，可这两步客户根本没输过账号密码。
    const fail = (channel: string, text: string, action: string) => authFailure(new Error(`Error invoking remote method '${channel}': Error: ${text}`), action)
    expect(fail('account:change-password', '服务暂时繁忙', '设新密码')).toEqual({ message: '设新密码失败：服务暂时繁忙。', kind: 'unknown' })
    expect(fail('account:reset-password', '账号服务响应格式不兼容', '重置密码')).toEqual({ message: '重置密码失败：账号服务响应格式不兼容。', kind: 'unknown' })
    expect(fail('account:change-password', '修改密码失败，服务返回 HTTP 502', '设新密码')).toEqual({ message: '设新密码失败，已保留输入内容，请稍后重试', kind: 'unknown' })
    expect(fail('account:reset-password', '重置密码失败，服务返回 HTTP 500', '重置密码')).toEqual({ message: '重置密码失败，已保留输入内容，请稍后重试', kind: 'unknown' })
    // 设新密码那步先拿临时密码登录，主进程那句「账号或密码错误」原样带出来，照样看得懂。
    expect(fail('account:login', '账号或密码错误，请检查后重试', '设新密码')).toEqual({ message: '设新密码失败：账号或密码错误，请检查后重试。', kind: 'unknown' })
    // 服务端说的准话照旧认得。
    expect(fail('account:change-password', 'Original password is incorrect', '设新密码').message).toBe('原密码错误，请重新输入')
    expect(fail('account:reset-password', 'Password reset link is invalid or has expired', '重置密码').kind).toBe('code')
    // 登录照旧：主进程那句「账号或密码错误」还是叫人检查密码。
    expect(fail('account:login', 'invalid password', '登录').kind).toBe('credentials')
    expect(fail('account:login', '账号或密码错误，请检查后重试', '登录')).toEqual({ message: '账号或密码不正确，请检查后重试', kind: 'credentials' })
  })
  it('does not let the broad network heuristics call a replaced certificate a timeout', () => {
    expect(authErrorMessage(new Error(networkFailureMessages.tls), '登录')).toBe(networkFailureMessages.tls)
    expect(authErrorMessage(new Error(networkFailureMessages.intercepted), '登录')).not.toContain('超时')
  })
  it('identifies local account storage failures without exposing details or blaming the password', () => {
    const expected = '暂时无法读取本机登录信息，已保存的数据不受影响。请完全退出并重新打开星芒；如仍有问题，请点击「联系客服」。'
    expect(authErrorMessage(new Error('账号安全存储不可用，原记录未修改'), '登录')).toBe(expected)
    expect(authErrorMessage('本地账号存储恢复失败：password credential diagnostic detail', '登录')).toBe(expected)
    expect(authErrorMessage(new Error('账号或密码不正确'), '登录')).toBe('账号或密码不正确，请检查后重试')
    const full = authErrorMessage(new Error("Error invoking remote method 'account:login': RealmAccountError: 本机保存的账号已满（最多 16 个）。请先在「切换账号」中移除一个不再使用的账号，再登录。"), '登录')
    expect(full).toContain('移除一个不再使用的')
    expect(full).not.toMatch(/安全存储|退出软件/)
  })
  it('tells a Mac customer how to answer the keychain prompt only when the keychain refused', () => {
    const generic = '暂时无法读取本机登录信息，已保存的数据不受影响。请完全退出并重新打开星芒；如仍有问题，请点击「联系客服」。'
    const refused = new Error("Error invoking remote method 'account:login': RealmAccountError: 账号安全存储不可用：系统加密服务没有放行，原记录未修改")
    expect(authFailure(refused, '登录', true, 'mac')).toEqual({ message: macKeychainRefusedMessage, kind: 'keychain' })
    expect(macKeychainRefusedMessage).toBe('Mac 钥匙串未授权，星芒无法读取本机登录信息，已保存的账号不受影响。请点击「重新打开星芒」，在钥匙串弹窗中输入本机开机密码并点击「始终允许」。如持续提示密码错误，请尝试以前使用的开机密码。')
    // Windows 没有钥匙串，Linux 存不了时只留在内存里、不报这句；平台还不知道时也不猜是 Mac。
    for (const os of ['win', 'linux', undefined] as const) expect(authFailure(refused, '登录', true, os)).toEqual({ message: generic, kind: 'support' })
    // 钥匙串好好的、是文件读不出来：重开也没用，不叫客户去点「始终允许」。
    expect(authFailure(new Error('账号安全存储不可用，原记录未修改'), '登录', true, 'mac')).toEqual({ message: generic, kind: 'support' })
    // 没网时主进程根本走不到这一步；真撞上了也先说存储，不说网络。
    expect(authFailure(refused, '登录', false, 'mac').kind).toBe('keychain')
  })
  it('tells a customer whose system disk is full to free space instead of relaunching or calling support', () => {
    // 主进程 realm-account-vault.ts 的 realmVaultDiskFullMessage（那边带 node:crypto，这里按字面写一份）。
    const diskFull = new Error("Error invoking remote method 'account:login': RealmAccountError: 账号安全存储不可用：磁盘空间不足，原记录未修改")
    expect(authDiskFullMessage).toBe('系统盘空间不足，请清理后再登录。')
    for (const os of ['win', 'mac', 'linux', undefined] as const) expect(authFailure(diskFull, '登录', true, os)).toEqual({ message: authDiskFullMessage, kind: 'final' })
    expect(authFailure(diskFull, '登录').message).not.toMatch(/找客服|退出星芒/)
    // 别的存储失败照旧是那句「读不出来」，不说成盘满。
    expect(authFailure(new Error('账号安全存储不可用，原记录未修改'), '登录').message).not.toBe(authDiskFullMessage)
  })
  it('keeps the reason the server gave instead of asking the user to try again later', () => {
    expect(authErrorMessage(new Error('User has been banned'), '登录')).toBe('该账号已被封禁，请联系客服')
    expect(authErrorMessage(new Error('New user registration has been disabled by administrator'), '注册')).toBe('当前暂未开放注册，请联系客服')
    expect(authErrorMessage(new Error('Password login has been disabled by administrator'), '登录')).toBe('当前暂不支持密码登录，请联系客服')
    expect(authErrorMessage(new Error('Database error, please contact the administrator'), '登录')).toBe('服务暂时不可用，请稍后重试')
    expect(authErrorMessage(new Error('Username already exists'), '注册')).toBe('该用户名已被占用，请更换；如为您本人的账号，请点击下方「前往登录」')
    expect(authErrorMessage(new Error('Email address is already in use'), '注册')).toBe('该邮箱已被注册，请直接登录，或更换邮箱后重试')
  })
  it('says the mailbox is not accepted when the server refuses its domain at send-code time', () => {
    const refused = new Error("Error invoking remote method 'account:send-verification-code': Error: This email address is not allowed by the administrator's email policy.")
    expect(authFailure(refused, '发送验证码')).toEqual({ message: '该邮箱暂不支持注册，请更换常用邮箱（如 QQ 邮箱）后重试', kind: 'unknown' })
  })
  // 注册发验证码失败/原因核对.md 第七、八节：服务器发信那一步的原话以前落到兜底或被认错。
  function sendCode(reason: string) {
    return authFailure(new Error(`Error invoking remote method 'account:send-verification-code': Error: ${reason}`), '发送验证码')
  }
  it('says the mailbox cannot receive mail when the mail server rejects the recipient', () => {
    for (const reason of ['550 User not found: someone@126.com', '550 5.1.1 <someone@126.com>: Recipient address rejected: User unknown', '553 Invalid recipient', 'User does not exist', 'No such user', 'Please enter a valid email address'])
      expect(sendCode(reason)).toEqual({ message: verificationMailboxMissingMessage, kind: 'final' })
    // Not "username or password is wrong": the login row of the server table used to win here.
    expect(sendCode('User does not exist').message).not.toContain('密码')
    // QQ-style senders use this wording for a restricted sender too, so it must not blame the address.
    expect(sendCode('550 Mailbox not found or access denied')).toEqual({ message: verificationMailNotSentMessage, kind: 'final' })
  })
  it('says the code mail was not sent, not that the customer network failed, when the server cannot send mail', () => {
    for (const reason of ['554 DT:SPM 163 smtp10, please see http://mail.163.com/help/help_spam_16.htm', '535 Login Fail. Please enter your authorization code to login', 'EOF', 'short response: ', 'SMTP 服务器未配置', 'dial tcp 203.0.113.9:465: i/o timeout'])
      expect(sendCode(reason)).toEqual({ message: verificationMailNotSentMessage, kind: 'final' })
  })
  it('does not call a code wrong before one was ever sent', () => {
    expect(sendCode('发送邮箱验证码失败，服务返回 HTTP 403')).toEqual({ message: verificationNotSentMessage, kind: 'unknown' })
    expect(sendCode('Not Found')).toEqual({ message: verificationNotSentMessage, kind: 'unknown' })
    expect(sendCode('net::ERR_HTTP2_PROTOCOL_ERROR')).toEqual({ message: verificationNotSentMessage, kind: 'unknown' })
    // The same wording still means a wrong code when the account is being created.
    expect(authFailure(new Error('验证码错误'), '创建账号').kind).toBe('code')
  })
  it('keeps the send-code answers the server table and rate limits already give', () => {
    expect(sendCode('421 too many connections').kind).toBe('wait')
    expect(sendCode('发送过于频繁，请等待 20 秒后再试')).toEqual({ message: '请求过于频繁，请 1 分钟后重试', kind: 'wait' })
    expect(sendCode('邮箱地址已被占用').kind).toBe('taken')
    expect(sendCode('无效的邮箱地址').message).toBe('发送验证码失败：无效的邮箱地址。')
    // Other actions keep their old fallback; only the send-code step points at the line switch.
    expect(authErrorMessage(new Error('Not Found'), '发送重置邮件')).toBe('发送重置邮件失败，已保留输入内容，请稍后重试')
    expect(authErrorMessage(new Error('dial tcp 203.0.113.9:465: i/o timeout'), '登录')).toBe('无法连接账号服务，请检查网络后重试。')
  })
  // 以前 409 落到「请稍后重试」：服务端的设备数满了，重试一万次也登不上。
  it('explains login device and frequency limits instead of asking to try again later', () => {
    const sessionLimit = authErrorMessage(new Error("Error invoking remote method 'account:login': Error: 这个账号同时登录的设备太多了，暂时登不上。"), '登录')
    expect(sessionLimit).toContain('「账号安全」中将不再使用的设备下线')
    expect(sessionLimit).toContain('联系客服')
    expect(sessionLimit).not.toMatch(/稍后重试|https?:|solov|\.cc/)
    expect(authErrorMessage(new Error('AUTH_SESSION_LIMIT'), '登录')).toBe(sessionLimit)
    expect(authErrorMessage(new Error('该账号近 24 小时内登录次数过多，请数小时后重试。'), '登录')).toBe('该账号近 24 小时内登录次数过多，请数小时后重试。')
    expect(authErrorMessage(new Error('AUTH_SESSION_ISSUANCE_LIMIT'), '登录')).toContain('数小时后')
    expect(authErrorMessage(new Error("Error invoking remote method 'account:login': Error: 登录过于频繁，请稍后重试。"), '登录')).toBe('登录过于频繁，请稍后重试。')
  })
  it('does not send an account that never had a password back to the password field', () => {
    expect(authErrorMessage(new Error('This account has no password set. Please use password reset or contact an administrator to reset it.'), '修改密码')).toBe('该账号尚未设置密码，请点击「找回密码」进行设置')
    expect(authErrorMessage(new Error('Original password is incorrect'), '修改密码')).toBe('原密码错误，请重新输入')
  })
})

describe('v2 onboarding readiness', () => {
  it('leaves the initial choice empty and keeps chat independent of local runtimes', () => {
    expect(resolveGuideReadiness(null, undefined, true)).toEqual({ prepared: false, connected: false })
    expect(resolveGuideReadiness('chat', undefined, false)).toEqual({ prepared: true, connected: false })
    expect(resolveGuideReadiness('chat', undefined, true)).toEqual({ prepared: true, connected: true })
  })
  it('does not require Node for the desktop route and preserves official connections', () => {
    expect(resolveGuideReadiness('codexDesktop', { id: 'codexDesktop', installed: true, configured: false, source: 'official', runtimeReady: false }, false)).toEqual({ prepared: true, connected: true })
  })
  it('does not wait for Node when the tool runs without it on this computer', () => {
    const grok = { id: 'grok' as const, installed: true, configured: true, source: 'account' as const, runtimeReady: false }
    expect(resolveGuideReadiness('grok', { ...grok, runtimeNotNeeded: true }, true).prepared).toBe(true)
    expect(resolveGuideReadiness('grok', grok, true).prepared).toBe(false)
  })
  it('requires confirmed runtime capability and does not overwrite unknown connections', () => {
    expect(resolveGuideReadiness('claude', { id: 'claude', installed: true, configured: true, source: 'account' }, true).prepared).toBe(false)
    expect(resolveGuideReadiness('claude', { id: 'claude', installed: true, configured: true, source: 'unknown', runtimeReady: true }, true).connected).toBe(false)
    expect(resolveGuideReadiness('claude', { id: 'claude', installed: true, configured: false, source: 'unknown', runtimeReady: true, keyState: 'otherSite' }, true).connected).toBe(false)
  })
  it('lets a usable key on the current site through, but never a key from another site', () => {
    // 同一个站上别的账号的 Key、替当前账号写过又被改动过的配置都还能用（方案盘查第 8、10 条）。
    const claude = { id: 'claude' as const, installed: true, configured: true, source: 'unknown' as const, runtimeReady: true }
    expect(resolveGuideReadiness('claude', { ...claude, keyState: 'otherAccount' }, true).connected).toBe(true)
    expect(resolveGuideReadiness('claude', { ...claude, keyState: 'changed' }, true).connected).toBe(true)
    expect(resolveGuideReadiness('claude', { ...claude, keyState: 'otherAccount', configured: false }, true).connected).toBe(false)
    expect(resolveGuideReadiness('claude', { ...claude, keyState: 'otherSite' }, true).connected).toBe(false)
    expect(resolveGuideReadiness('codexDesktop', { id: 'codexDesktop', installed: true, configured: true, source: 'account', supported: false }, true).prepared).toBe(false)
  })
  it('does not call an official Codex connected before ChatGPT has been signed in', () => {
    const codex = { id: 'codex' as const, installed: true, configured: true, source: 'official' as const, runtimeReady: true }
    expect(resolveGuideReadiness('codex', { ...codex, officialLoginRequired: true }, true).connected).toBe(false)
    expect(resolveGuideReadiness('codex', codex, true).connected).toBe(true)
    const desktop = { id: 'codexDesktop' as const, installed: true, configured: true, source: 'official' as const }
    expect(resolveGuideReadiness('codexDesktop', { ...desktop, officialLoginRequired: true }, true)).toEqual({ prepared: true, connected: false })
    expect(resolveGuideReadiness('codexDesktop', desktop, true)).toEqual({ prepared: true, connected: true })
  })
  it('only reads an official login state out of a config that actually records one', () => {
    expect(guideOfficialLoginRequired('codex', 'official', { codexAuthMode: null })).toBe(true)
    expect(guideOfficialLoginRequired('codex', 'official', { codexAuthMode: 'apikey' })).toBe(true)
    expect(guideOfficialLoginRequired('codex', 'official', undefined)).toBe(true)
    expect(guideOfficialLoginRequired('codex', 'official', { codexAuthMode: 'chatgpt' })).toBe(false)
    expect(guideOfficialLoginRequired('codex', 'account', { codexAuthMode: null })).toBe(false)
    for (const provider of ['claude', 'grok'] as const) expect(guideOfficialLoginRequired(provider, 'official', { codexAuthMode: null })).toBe(false)
  })
  it('flags an official login it could not read, without treating it as missing', () => {
    expect(guideOfficialLoginUnknown('official', { officialLoginPresent: null })).toBe(true)
    expect(guideOfficialLoginUnknown('official', { officialLoginPresent: true })).toBe(false)
    expect(guideOfficialLoginUnknown('official', { officialLoginPresent: false })).toBe(false)
    expect(guideOfficialLoginUnknown('official', {})).toBe(false)
    expect(guideOfficialLoginUnknown('official', undefined)).toBe(false)
    expect(guideOfficialLoginUnknown('account', { officialLoginPresent: null })).toBe(false)
    const claude = { id: 'claude' as const, installed: true, configured: true, source: 'official' as const, runtimeReady: true, officialLoginUnknown: true }
    expect(resolveGuideReadiness('claude', claude, true)).toEqual({ prepared: true, connected: true })
  })
  it('requires Node and the installed CLI, never Python, for a command-line route', () => {
    for (const id of ['claude', 'codex', 'grok'] as const) {
      const tool = { id, installed: true, configured: true, source: 'account' as const, runtimeReady: true }
      expect(resolveGuideReadiness(id, tool, true).prepared).toBe(true)
      expect(resolveGuideReadiness(id, { ...tool, runtimeReady: false }, true).prepared).toBe(false)
      expect(resolveGuideReadiness(id, { ...tool, installed: false }, true).prepared).toBe(false)
    }
  })
})

describe('v2 registration email typos', () => {
  it('turns full-width at signs, full stops and padding into a plain address', () => {
    expect(normalizeEmail(' 123456＠qq。com ')).toBe('123456@qq.com')
    expect(normalizeEmail('\u3000abc﹫163．com\u3000')).toBe('abc@163.com')
    expect(normalizeEmail('a@b｡cn')).toBe('a@b.cn')
    expect(normalizeEmail('plain@example.test')).toBe('plain@example.test')
  })
  it('corrects a full-width address typed into the login account box but leaves a username alone (F2)', () => {
    expect(normalizeLoginAccount(' 123456＠qq。com ')).toBe('123456@qq.com')
    expect(normalizeLoginAccount('　abc﹫163．com　')).toBe('abc@163.com')
    expect(normalizeLoginAccount('person@example｡test')).toBe('person@example.test')
    expect(normalizeLoginAccount('plain@example.test')).toBe('plain@example.test')
    // A username is only trimmed, the way the login box always treated it.
    expect(normalizeLoginAccount('  fixture-member  ')).toBe('fixture-member')
    expect(normalizeLoginAccount('张三。李四')).toBe('张三。李四')
    // An at sign that still does not make an address is not rewritten into something the user never typed.
    expect(normalizeLoginAccount('星芒＠会员')).toBe('星芒＠会员')
    expect(normalizeLoginAccount('　')).toBe('')
  })
  it('accepts a full-width address in the registration check once normalized', () => {
    const draft: RegistrationDraft = { username: 'u', email: '123456＠qq。com', password: 'long-password', code: '', invite: '', agreed: true }
    expect(validateRegistration(draft, false)).toEqual({})
  })
  it('suggests the common mailbox a customer most likely meant', () => {
    const cases: Array<[string, string]> = [
      ['123456@qq.con', '123456@qq.com'], ['123456@qq.cn', '123456@qq.com'], ['abc@163.co', 'abc@163.com'], ['abc@126.cm', 'abc@126.com'],
      ['abc@gmial.com', 'abc@gmail.com'], ['abc@gamil.com', 'abc@gmail.com'], ['abc@gmai.com', 'abc@gmail.com'], ['abc@gmial.con', 'abc@gmail.com'],
      ['abc@hotmial.com', 'abc@hotmail.com'], ['abc@outlok.com', 'abc@outlook.com'], ['abc@foxmial.com', 'abc@foxmail.com'], ['abc@yeah.nte', 'abc@yeah.net'],
      ['ABC@QQ.CON', 'ABC@qq.com'], ['123456＠qq。con', '123456@qq.com'],
    ]
    for (const [typed, meant] of cases) expect(suggestEmailCorrection(typed), typed).toBe(meant)
  })
  it('leaves real and unfamiliar mailboxes alone', () => {
    for (const email of ['a@qq.com', 'a@163.com', 'a@126.com', 'a@139.com', 'a@yeah.net', 'a@sina.cn', 'a@vip.qq.com', 'a@mail.com', 'a@email.com', 'a@company.example', 'a@136.com', 'a@sohu.com', 'a@gmail.org', 'not-an-email', '']) {
      expect(suggestEmailCorrection(email), email).toBeNull()
    }
  })
})
describe('recovery new password', () => {
  it('applies the registration length rule and requires a matching confirmation', () => {
    expect(validateNewPassword('my-own-password', 'my-own-password')).toEqual({})
    expect(validateNewPassword('short', 'short').password).toBe('新密码至少 8 位')
    expect(validateNewPassword('a'.repeat(21), 'a'.repeat(21)).password).toBe('新密码不能超过 20 位')
    expect(validateNewPassword('my-own-password', '').confirm).toBe('请再次输入新密码')
    expect(validateNewPassword('my-own-password', 'my-own-passwor').confirm).toBe('两次密码不一致')
    // Passwords are forwarded exactly as typed, so surrounding spaces count toward the length.
    expect(validateNewPassword(' 1234567', ' 1234567')).toEqual({})
  })
})

describe('recovery password change outcome', () => {
  const login = { account: { userId: 7, username: 'sleet', group: 'default', role: 1, quota: 0, usedQuota: 0 }, accessExpiresAt: null, siteId: 'solov' as const }
  it('counts only the very account just signed in, on the same source, as still signed in', () => {
    expect(sessionMatchesLogin({ authenticated: true, account: login.account, siteId: 'solov' }, login, 'solov')).toBe(true)
    expect(sessionMatchesLogin({ authenticated: true, account: login.account }, login, 'solov')).toBe(true)
    expect(sessionMatchesLogin({ authenticated: false, account: null, siteId: 'solov' }, login, 'solov')).toBe(false)
    expect(sessionMatchesLogin(null, login, 'solov')).toBe(false)
    expect(sessionMatchesLogin({ authenticated: true, account: { ...login.account, userId: 8 }, siteId: 'solov' }, login, 'solov')).toBe(false)
    expect(sessionMatchesLogin({ authenticated: true, account: login.account, siteId: 'solov-api' }, login, 'solov')).toBe(false)
  })
  it('does not take a change that lost its login halfway or got no answer as proof the new password was not set', () => {
    const lost = new Error("Error invoking remote method 'account:change-password': Error: 账号刚刚切换，请重试")
    const unanswered = new Error(`Error invoking remote method 'account:change-password': Error: ${networkFailureMessages.timeout}（修改密码请求失败）`)
    expect(passwordChangeOutcomeUnknown(authFailure(lost, '设新密码').kind)).toBe(true)
    expect(passwordChangeOutcomeUnknown(authFailure(unanswered, '设新密码').kind)).toBe(true)
    expect(passwordChangeOutcomeUnknown(authFailure(new Error('x'), '设新密码', false).kind)).toBe(true)
  })
  it('reads the main process\'s "no answer" sentence as an unknown outcome and shows it as a plain reason (N6)', () => {
    const unconfirmed = new Error(`Error invoking remote method 'account:change-password': Error: ${passwordChangeUnconfirmedMessage}`)
    const failure = authFailure(unconfirmed, '设新密码')
    expect(passwordChangeOutcomeUnknown(failure.kind)).toBe(true)
    expect(failure.message).toBe('设新密码失败：没等到账号服务的回话。')
  })
  it('trusts a refusal the server spelled out', () => {
    expect(passwordChangeOutcomeUnknown(authFailure(new Error('HTTP 429 Too Many Requests'), '设新密码').kind)).toBe(false)
    expect(passwordChangeOutcomeUnknown(authFailure(new Error('此账号需要两步验证'), '设新密码').kind)).toBe(false)
  })
})

describe('registration status failures', () => {
  function ipcError(text: string) { return new Error(`Error invoking remote method 'account:get-status': Error: ${text}（账号服务状态查询请求超时）`) }

  it('retries once and names proxy software when the service times out or is cut off', () => {
    for (const reason of ['timeout', 'refused'] as const) {
      expect(registrationStatusFailure(ipcError(networkFailureMessages[reason]), true)).toEqual({ message: registrationUnreachableMessage, retry: true, offline: false })
    }
  })

  it('retries DNS failures but keeps the shared explanation', () => {
    expect(registrationStatusFailure(ipcError(networkFailureMessages.dns), true)).toEqual({ message: networkFailureMessages.dns, retry: true, offline: false })
  })

  it('says the computer is offline instead of timing out and waits for the network', () => {
    expect(registrationStatusFailure(ipcError(networkFailureMessages.timeout), false)).toEqual({ message: registrationOfflineMessage, retry: false, offline: true })
    expect(registrationStatusFailure(ipcError(networkFailureMessages.offline), true)).toEqual({ message: registrationOfflineMessage, retry: false, offline: true })
  })

  it('does not retry failures a second attempt cannot fix', () => {
    expect(registrationStatusFailure(ipcError(networkFailureMessages.tls), true)).toEqual({ message: networkFailureMessages.tls, retry: false, offline: false })
    expect(registrationStatusFailure(ipcError(networkFailureMessages.serviceUnavailable), true)).toEqual({ message: networkFailureMessages.serviceUnavailable, retry: false, offline: false })
    expect(registrationStatusFailure(new Error('boom'), true)).toEqual({ message: '读取账号设置失败，已保留输入内容，请稍后重试', retry: false, offline: false })
  })

  it('keeps technical words and site names out of the registration-only copy', () => {
    for (const text of [registrationOfflineMessage, registrationUnreachableMessage]) expect(text).not.toMatch(/solov|星芒|DNS|proxy|超时|PATH/i)
  })
})
