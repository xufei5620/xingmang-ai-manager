import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  CHAT_VOICE_INPUT_STATES,
  createMockUiBackend,
  type AccountDomainEvent,
  type ChatDomainEvent,
  type FirstRunDomainEvent,
} from '../xingmang/core'

describe('xingmang/core M1-01 Batch 3 account, firstRun, chat additions & permission fallback', () => {
  it('account: covers all 18 methods, dual-site capabilities, 2FA, reauth, changePassword forced invalidation & I3 zero secret leakage', async () => {
    const xmBackend = createMockUiBackend({ scenario: 'unauthenticated', siteId: 'xm', platform: 'windows' })
    const apiBackend = createMockUiBackend({ scenario: 'unauthenticated', siteId: 'api', platform: 'macos' })
    const linuxBackend = createMockUiBackend({ scenario: 'unauthenticated', siteId: 'xm', platform: 'linux' })

    const xmEvents: AccountDomainEvent[] = []
    xmBackend.account.subscribe((ev) => xmEvents.push(ev))
    const observedOutputs: unknown[] = []

    // 1. 双站与三平台能力矩阵（含 accountKind、口令上下限、记住口令、登录设备；已彻底移除头像相关字段）
    const xmCaps = await xmBackend.account.getCapabilities()
    const apiCaps = await apiBackend.account.getCapabilities()
    const linuxCaps = await linuxBackend.account.getCapabilities()
    expect(xmCaps.ok && xmCaps.data.capabilities).toEqual({
      accountKind: 'xingmang',
      supportsPasswordLogin: true,
      supportsVerificationCodeLogin: false,
      supportsRegistration: true,
      requiresRegistrationEmailCode: true,
      supportsPasswordReset: true,
      supportsTwoFactorLogin: true,
      supportsSavedAccountSwitch: true,
      supportsDisplayNameUpdate: true,
      supportsChangePassword: true,
      supportsPersistentSession: true,
      supportsRememberLogin: true,
      supportsLoginDevices: true,
      passwordMinLength: 8,
      passwordMaxLength: 20,
    })
    expect(apiCaps.ok && apiCaps.data.capabilities).toEqual({
      accountKind: 'legacy',
      supportsPasswordLogin: true,
      supportsVerificationCodeLogin: false,
      supportsRegistration: false,
      requiresRegistrationEmailCode: false,
      supportsPasswordReset: false,
      supportsTwoFactorLogin: false,
      supportsSavedAccountSwitch: true,
      supportsDisplayNameUpdate: true,
      supportsChangePassword: true,
      supportsPersistentSession: true,
      supportsRememberLogin: true,
      supportsLoginDevices: false,
      passwordMinLength: 6,
      passwordMaxLength: 256,
    })
    expect(linuxCaps.ok && linuxCaps.data.capabilities.accountKind).toBe('xingmang')
    expect(linuxCaps.ok && linuxCaps.data.capabilities.supportsPersistentSession).toBe(false)
    expect(linuxCaps.ok && linuxCaps.data.capabilities.supportsRememberLogin).toBe(false)
    expect('updateAvatar' in xmBackend.account).toBe(false)
    expect('supportsAvatarUpdate' in (xmCaps.ok ? xmCaps.data.capabilities : {})).toBe(false)

    const linuxGetRem = await linuxBackend.account.getRememberedLogin()
    expect(!linuxGetRem.ok && linuxGetRem.error.code).toBe('UNSUPPORTED')
    const linuxClearRem = await linuxBackend.account.clearRememberedLogin()
    expect(!linuxClearRem.ok && linuxClearRem.error.code).toBe('UNSUPPORTED')

    // 未登录状态下先校验退出登录报错，以及已保存账号仅列当前安装包归属的账号域
    const unauthLogout = await xmBackend.account.logout()
    expect(!unauthLogout.ok && unauthLogout.error.code).toBe('UNAUTHENTICATED')
    const xmSavedUnauth = await xmBackend.account.listSavedAccounts()
    expect(xmSavedUnauth.ok && xmSavedUnauth.data.every((item) => item.savedAccountId.startsWith('saved-xm-'))).toBe(true)
    const apiSavedUnauth = await apiBackend.account.listSavedAccounts()
    expect(apiSavedUnauth.ok && apiSavedUnauth.data.every((item) => item.savedAccountId.startsWith('saved-api-'))).toBe(true)
    expect(apiSavedUnauth.ok && apiSavedUnauth.data.some((item) => item.savedAccountId === 'saved-api-20001')).toBe(true)

    // 2. 注册与邮箱验证码（已注册邮箱默认反枚举不发码 + 可切换已注册拒绝开关 + 注册后直接登录 + 自动登录失败分支）
    const apiSendReg = await apiBackend.account.sendRegistrationCode({ email: 'new@example.com' })
    expect(!apiSendReg.ok && apiSendReg.error.code).toBe('REGISTRATION_DISABLED')

    const antiEnumExisting = await xmBackend.account.sendRegistrationCode({ email: 'demo@example.com' })
    expect(antiEnumExisting.ok && antiEnumExisting.data.sent).toBe(true)
    expect(xmBackend.mockAccount.hasIssuedRegistrationCode('demo@example.com')).toBe(false)
    const antiEnumRegisterAttempt = await xmBackend.account.register({
      username: 'enum_probe',
      email: 'demo@example.com',
      registerPassword: 'RegPass999!',
      verificationCode: '654321',
    })
    expect(!antiEnumRegisterAttempt.ok && antiEnumRegisterAttempt.error.code).toBe('ACCOUNT_ALREADY_EXISTS')

    xmBackend.mockAccount.setRejectRegisteredEmailCode(true)
    const explicitExistsSend = await xmBackend.account.sendRegistrationCode({ email: 'demo@example.com' })
    expect(!explicitExistsSend.ok && explicitExistsSend.error.code).toBe('ACCOUNT_ALREADY_EXISTS')
    xmBackend.mockAccount.setRejectRegisteredEmailCode(false)

    const shortRegPass = await xmBackend.account.register({
      username: 'short_pw_user',
      email: 'short@example.com',
      registerPassword: 'Short7!',
      verificationCode: '654321',
    })
    expect(!shortRegPass.ok && shortRegPass.error.code).toBe('INVALID_INPUT')
    const overMaxRegPass = await xmBackend.account.register({
      username: 'long_pw_user',
      email: 'long@example.com',
      registerPassword: 'OverTwentyChars12345!',
      verificationCode: '654321',
    })
    expect(!overMaxRegPass.ok && overMaxRegPass.error.code).toBe('INVALID_INPUT')

    const badReg = await xmBackend.account.register({
      username: 'new_user_1',
      email: 'new@example.com',
      registerPassword: 'RegPass999!',
    })
    expect(!badReg.ok && badReg.error.code).toBe('EMAIL_CODE_REQUIRED')
    const sendRegCode = await xmBackend.account.sendRegistrationCode({ email: 'new@example.com' })
    expect(sendRegCode.ok && sendRegCode.data.sent).toBe(true)
    expect(xmBackend.mockAccount.hasIssuedRegistrationCode('new@example.com')).toBe(true)
    const badCodeReg = await xmBackend.account.register({
      username: 'new_user_1',
      email: 'new@example.com',
      registerPassword: 'RegPass999!',
      verificationCode: '000000',
    })
    expect(!badCodeReg.ok && badCodeReg.error.code).toBe('EMAIL_CODE_INVALID')
    const okReg = await xmBackend.account.register({
      username: 'new_user_1',
      email: 'new@example.com',
      registerPassword: 'RegPass999!',
      verificationCode: '654321',
    })
    expect(okReg.ok && okReg.data.status === 'signed-in').toBe(true)
    expect(okReg.ok && okReg.data.status === 'signed-in' && okReg.data.session.authenticated).toBe(true)
    expect(xmBackend.getLease()?.userId).toBe(okReg.ok && okReg.data.status === 'signed-in' ? okReg.data.session.lease?.userId : -1)
    observedOutputs.push(okReg)
    await xmBackend.account.logout()

    // 注册成功但内部自动登录失败 -> 返回 registered-login-failed（区分注册已成但未完成登录）
    await xmBackend.account.sendRegistrationCode({ email: 'new2@example.com' })
    xmBackend.mockAccount.setNextFailure('registerAutoLogin', 'NETWORK_ERROR')
    const regAutoLoginFail = await xmBackend.account.register({
      username: 'new_user_2',
      email: 'new2@example.com',
      registerPassword: 'RegPass999!',
      verificationCode: '654321',
    })
    expect(regAutoLoginFail.ok && regAutoLoginFail.data.status).toBe('registered-login-failed')
    expect(
      regAutoLoginFail.ok &&
        regAutoLoginFail.data.status === 'registered-login-failed' &&
        regAutoLoginFail.data.failureCode,
    ).toBe('NETWORK_ERROR')
    expect(xmBackend.getLease()).toBeNull()
    const manualLoginAfterRegFail = await xmBackend.account.login({
      identifier: 'new_user_2',
      loginPassword: 'RegPass999!',
    })
    expect(manualLoginAfterRegFail.ok && manualLoginAfterRegFail.data.status).toBe('authenticated')
    await xmBackend.account.logout()
    observedOutputs.push(regAutoLoginFail, manualLoginAfterRegFail)

    // 3. 登录失败、超长口令拒收与两步验证流程（成功 + 错误码 + 过期 + api 不支持提交 2FA）
    const wrongLogin = await xmBackend.account.login({
      identifier: 'demo@example.com',
      loginPassword: 'WrongPassword!',
    })
    expect(!wrongLogin.ok && wrongLogin.error.code).toBe('INVALID_CREDENTIALS')
    const twoFactorStart = await xmBackend.account.login({
      identifier: '2fa@example.com',
      loginPassword: 'Pass1234!',
    })
    expect(twoFactorStart.ok && twoFactorStart.data.status).toBe('two-factor-required')
    const badTwoFa = await xmBackend.account.submitTwoFactorCode({ twoFactorCode: '000000' })
    expect(!badTwoFa.ok && badTwoFa.error.code).toBe('TWO_FACTOR_INVALID_CODE')
    xmBackend.mockAccount.expirePendingTwoFactor()
    const expiredTwoFa = await xmBackend.account.submitTwoFactorCode({ twoFactorCode: '123456' })
    expect(!expiredTwoFa.ok && expiredTwoFa.error.code).toBe('TWO_FACTOR_EXPIRED')
    await xmBackend.account.login({ identifier: '2fa@example.com', loginPassword: 'Pass1234!' })
    const okTwoFa = await xmBackend.account.submitTwoFactorCode({ twoFactorCode: '123456' })
    expect(okTwoFa.ok && okTwoFa.data.authenticated).toBe(true)
    expect(xmBackend.getLease()?.userId).toBe(10003)
    observedOutputs.push(twoFactorStart, okTwoFa)

    const apiTwoFa = await apiBackend.account.submitTwoFactorCode({ twoFactorCode: '123456' })
    expect(!apiTwoFa.ok && apiTwoFa.error.code).toBe('UNSUPPORTED')

    // 3b. 重验同样支持两步验证（2FA 账号过期后 reauthenticate 返回 two-factor-required，再输码恢复）
    xmBackend.mockAccount.simulateSessionExpired('sessionExpired')
    expect(xmBackend.getLease()).toBeNull()
    const twoFaReauth = await xmBackend.account.reauthenticate({ loginPassword: 'Pass1234!' })
    expect(twoFaReauth.ok && twoFaReauth.data.status).toBe('two-factor-required')
    expect(xmBackend.getLease()).toBeNull()
    const twoFaReauthConfirm = await xmBackend.account.submitTwoFactorCode({ twoFactorCode: '123456' })
    expect(twoFaReauthConfirm.ok && twoFaReauthConfirm.data.authenticated).toBe(true)
    expect(xmBackend.getLease()?.userId).toBe(10003)
    observedOutputs.push(twoFaReauth, twoFaReauthConfirm)

    // 4. 已保存账号列表、切换、过期阻断与移除（不能移除当前登录账号）
    const savedList = await xmBackend.account.listSavedAccounts()
    expect(savedList.ok && savedList.data.length).toBeGreaterThanOrEqual(3)
    const missingSwitch = await xmBackend.account.switchSavedAccount({ savedAccountId: 'missing-id' })
    expect(!missingSwitch.ok && missingSwitch.error.code).toBe('SAVED_ACCOUNT_NOT_FOUND')
    xmBackend.mockAccount.setSavedAccountExpired('saved-xm-10002', true)
    const expiredSwitch = await xmBackend.account.switchSavedAccount({ savedAccountId: 'saved-xm-10002' })
    expect(!expiredSwitch.ok && expiredSwitch.error.code).toBe('SAVED_ACCOUNT_EXPIRED')
    expect(xmBackend.getLease()?.userId).toBe(10003)
    const removeSelf = await xmBackend.account.removeSavedAccount({ savedAccountId: 'saved-xm-twofa' })
    expect(!removeSelf.ok && removeSelf.error.code).toBe('ACTIVE_ACCOUNT_CANNOT_REMOVE')
    const okSwitch = await xmBackend.account.switchSavedAccount({ savedAccountId: 'saved-xm-10001' })
    expect(okSwitch.ok && okSwitch.data.account?.userId).toBe(10001)
    const disposableSaved = savedList.ok ? savedList.data.find((item) => item.username === 'new_user_2') : undefined
    expect(Boolean(disposableSaved)).toBe(true)
    const okRemoveOther = await xmBackend.account.removeSavedAccount({ savedAccountId: disposableSaved!.savedAccountId })
    expect(okRemoveOther.ok && okRemoveOther.data.removed).toBe(true)

    // 5. 资料读取与改显示名（不含任何头像字段）
    const profileRes = await xmBackend.account.getProfile()
    expect(profileRes.ok && !('avatarSupported' in profileRes.data)).toBe(true)
    const badName = await xmBackend.account.updateDisplayName({ displayName: 'sk-123456' })
    expect(!badName.ok && badName.error.code).toBe('INVALID_INPUT')
    const goodName = await xmBackend.account.updateDisplayName({ displayName: '星芒老板' })
    expect(goodName.ok && goodName.data.displayName).toBe('星芒老板')
    observedOutputs.push(profileRes, goodName)

    // 6. 过期提示与重验（失败保持原提示，成功恢复登录态）
    xmBackend.mockAccount.simulateSessionExpired('sessionExpired')
    expect(xmBackend.getLease()).toBeNull()
    const expiredSess = await xmBackend.account.getSession()
    expect(expiredSess.ok && !expiredSess.data.authenticated && expiredSess.data.expiredNotice?.reason).toBe('sessionExpired')
    const badReauth = await xmBackend.account.reauthenticate({ loginPassword: 'WrongPassword!' })
    expect(!badReauth.ok && badReauth.error.code).toBe('INVALID_CREDENTIALS')
    const stillExpired = await xmBackend.account.getSession()
    expect(stillExpired.ok && stillExpired.data.expiredNotice?.reason).toBe('sessionExpired')
    const crossReauth = await xmBackend.account.reauthenticate({
      savedAccountId: 'saved-xm-10002',
      loginPassword: 'Pass1234!',
    })
    expect(!crossReauth.ok && crossReauth.error.code).toBe('INVALID_INPUT')
    const stillExpiredAfterMismatch = await xmBackend.account.getSession()
    expect(stillExpiredAfterMismatch.ok && stillExpiredAfterMismatch.data.expiredNotice?.reason).toBe('sessionExpired')
    const okReauth = await xmBackend.account.reauthenticate({ loginPassword: 'Pass1234!' })
    expect(okReauth.ok && okReauth.data.status === 'authenticated' && okReauth.data.session.authenticated).toBe(true)

    // 7. 修改密码：未确认回执强制清本地会话；星芒确认成功保持登录（requiresRelogin: false 且 sessionRevision 不变）；历史账号要求重登（requiresRelogin: true）
    const tooLongXmChange = await xmBackend.account.changePassword({
      currentPassword: 'Pass1234!',
      newPassword: 'TooLongXmPassword12345!',
    })
    expect(!tooLongXmChange.ok && tooLongXmChange.error.code).toBe('INVALID_INPUT')

    xmBackend.mockAccount.setNextFailure('changePassword', 'PASSWORD_CHANGE_UNCONFIRMED')
    const unconfirmedChange = await xmBackend.account.changePassword({
      currentPassword: 'Pass1234!',
      newPassword: 'TempUnconfirmed1!',
    })
    expect(!unconfirmedChange.ok && unconfirmedChange.error.code).toBe('PASSWORD_CHANGE_UNCONFIRMED')
    expect(xmBackend.getLease()).toBeNull()
    const afterUnconfirmedSess = await xmBackend.account.getSession()
    expect(afterUnconfirmedSess.ok && afterUnconfirmedSess.data.expiredNotice?.reason).toBe('passwordChanged')

    await xmBackend.account.reauthenticate({ loginPassword: 'Pass1234!' })
    const revBeforeXmChange = (await xmBackend.account.getSession())
    const xmRevBefore = revBeforeXmChange.ok ? revBeforeXmChange.data.sessionRevision : -1
    const okChange = await xmBackend.account.changePassword({
      currentPassword: 'Pass1234!',
      newPassword: 'NewPass999!',
    })
    expect(okChange.ok && okChange.data.requiresRelogin).toBe(false)
    expect(okChange.ok && okChange.data.sessionRevision).toBe(xmRevBefore)
    expect(xmBackend.getLease()?.userId).toBe(10001)
    const xmSessAfterChange = await xmBackend.account.getSession()
    expect(xmSessAfterChange.ok && xmSessAfterChange.data.authenticated && xmSessAfterChange.data.sessionRevision).toBe(xmRevBefore)
    await xmBackend.account.logout()
    const oldPassLogin = await xmBackend.account.login({ identifier: 'demo@example.com', loginPassword: 'Pass1234!' })
    expect(!oldPassLogin.ok && oldPassLogin.error.code).toBe('INVALID_CREDENTIALS')
    const newPassLogin = await xmBackend.account.login({ identifier: 'demo@example.com', loginPassword: 'NewPass999!' })
    expect(newPassLogin.ok && newPassLogin.data.status).toBe('authenticated')

    // 历史账号改密：支持 6..256 位上下限且确认成功后 requiresRelogin: true 并递增 sessionRevision 退出登录
    const apiLogin = await apiBackend.account.login({ identifier: 'legacy@example.com', loginPassword: 'Pass1234!' })
    expect(apiLogin.ok && apiLogin.data.status).toBe('authenticated')
    const apiShortPass = await apiBackend.account.changePassword({
      currentPassword: 'Pass1234!',
      newPassword: 'Abc12',
    })
    expect(!apiShortPass.ok && apiShortPass.error.code).toBe('INVALID_INPUT')
    const apiOverLongPass = await apiBackend.account.changePassword({
      currentPassword: 'Pass1234!',
      newPassword: 'A'.repeat(257),
    })
    expect(!apiOverLongPass.ok && apiOverLongPass.error.code).toBe('INVALID_INPUT')
    const apiSessBefore = await apiBackend.account.getSession()
    const apiRevBefore = apiSessBefore.ok ? apiSessBefore.data.sessionRevision : -1
    const apiMaxAllowed = 'L'.repeat(256)
    const apiOkChange = await apiBackend.account.changePassword({
      currentPassword: 'Pass1234!',
      newPassword: apiMaxAllowed,
    })
    expect(apiOkChange.ok && apiOkChange.data.requiresRelogin).toBe(true)
    expect(apiOkChange.ok && apiOkChange.data.sessionRevision).toBeGreaterThan(apiRevBefore)
    expect(apiBackend.getLease()).toBeNull()
    const apiOldRelogin = await apiBackend.account.login({ identifier: 'legacy@example.com', loginPassword: 'Pass1234!' })
    expect(!apiOldRelogin.ok && apiOldRelogin.error.code).toBe('INVALID_CREDENTIALS')
    const apiNewRelogin = await apiBackend.account.login({ identifier: 'legacy@example.com', loginPassword: apiMaxAllowed })
    expect(apiNewRelogin.ok && apiNewRelogin.data.status).toBe('authenticated')
    observedOutputs.push(unconfirmedChange, okChange, newPassLogin, apiOkChange, apiNewRelogin)

    // 8. 单方法找回口令全链路：粘贴重置链接/邮件正文 -> 内存临时登录 -> 改设客户新口令（4 种分支全覆盖，绝不暴露临时口令或新口令）
    const apiReset = await apiBackend.account.sendPasswordResetCode({ email: 'legacy@example.com' })
    expect(!apiReset.ok && apiReset.error.code).toBe('PASSWORD_RESET_UNSUPPORTED')
    const apiDirectReset = await apiBackend.account.resetPassword({
      email: 'legacy@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'ResetNew9!',
    })
    expect(!apiDirectReset.ok && apiDirectReset.error.code).toBe('PASSWORD_RESET_UNSUPPORTED')

    const sendReset = await xmBackend.account.sendPasswordResetCode({ email: 'demo@example.com' })
    expect(sendReset.ok && sendReset.data.sent).toBe(true)
    const badReset = await xmBackend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=000000',
      newLoginPassword: 'ResetNew9!',
    })
    expect(!badReset.ok && badReset.error.code).toBe('EMAIL_CODE_INVALID')
    const okReset = await xmBackend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: '请点击此重置链接继续：https://example.test/reset?token=888666 并按提示操作',
      newLoginPassword: 'ResetNew9!',
      rememberLogin: true,
    })
    expect(okReset.ok && okReset.data.status).toBe('signed-in')
    expect(xmBackend.getLease()?.userId).toBe(10001)
    const oldAfterReset = await xmBackend.account.login({ identifier: 'demo@example.com', loginPassword: 'NewPass999!' })
    expect(!oldAfterReset.ok && oldAfterReset.error.code).toBe('INVALID_CREDENTIALS')
    await xmBackend.account.logout()
    const newAfterReset = await xmBackend.account.login({ identifier: 'demo@example.com', loginPassword: 'ResetNew9!' })
    expect(newAfterReset.ok && newAfterReset.data.status).toBe('authenticated')

    // 8b. 找回口令触发两步验证（needs-two-factor -> submitTwoFactorCode 后自动完成改设新口令并登录）
    await xmBackend.account.sendPasswordResetCode({ email: '2fa@example.com' })
    const twoFaReset = await xmBackend.account.resetPassword({
      email: '2fa@example.com',
      resetInput: '您好，您的重置码：888666，请在5分钟内完成。',
      newLoginPassword: 'ResetTwoFa9!',
    })
    expect(twoFaReset.ok && twoFaReset.data.status).toBe('needs-two-factor')
    const twoFaResetConfirm = await xmBackend.account.submitTwoFactorCode({ twoFactorCode: '123456' })
    expect(twoFaResetConfirm.ok && twoFaResetConfirm.data.authenticated && twoFaResetConfirm.data.lease?.userId).toBe(10003)

    // 8c. 找回密码：临时登录失败（newPasswordApplyFailed + 明确提示且不可复用）；临时登录已过但改设新密码失败（temporary 可补完改密 / unknown 回执未知）
    await xmBackend.account.sendPasswordResetCode({ email: 'demo@example.com' })
    xmBackend.mockAccount.setNextFailure('resetPasswordTempLogin', 'NETWORK_ERROR')
    const tempLoginFailReset = await xmBackend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'TempResetFail9!',
    })
    expect(tempLoginFailReset.ok).toBe(true)
    if (tempLoginFailReset.ok && tempLoginFailReset.data.status === 'newPasswordApplyFailed') {
      expect(tempLoginFailReset.data.activeCredentialKind).toBe('temporary')
      expect(tempLoginFailReset.data.authenticated).toBe(false)
      expect(tempLoginFailReset.data.canRetryApplyNewPassword).toBe(false)
      expect(tempLoginFailReset.data.customerMessage).toBe('原密码已失效，新密码还没有设置成功，请重新获取重置邮件。')
    } else {
      throw new Error('expected newPasswordApplyFailed result when resetPasswordTempLogin fails')
    }
    const oldAfterTempFail = await xmBackend.account.login({
      identifier: 'demo@example.com',
      loginPassword: 'ResetNew9!',
    })
    expect(!oldAfterTempFail.ok && oldAfterTempFail.error.code).toBe('INVALID_CREDENTIALS')
    const reuseAfterTempFail = await xmBackend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'TempResetFail9!',
    })
    expect(!reuseAfterTempFail.ok && reuseAfterTempFail.error.code).toBe('EMAIL_CODE_INVALID')

    await xmBackend.account.sendPasswordResetCode({ email: 'demo@example.com' })
    xmBackend.mockAccount.setNextFailure('resetPasswordApplyNewPassword', 'SERVER_ERROR')
    const applyFailTempReset = await xmBackend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'RetryApply9!',
    })
    expect(applyFailTempReset.ok && applyFailTempReset.data.status).toBe('newPasswordApplyFailed')
    if (applyFailTempReset.ok && applyFailTempReset.data.status === 'newPasswordApplyFailed') {
      expect(applyFailTempReset.data.activeCredentialKind).toBe('temporary')
      expect(applyFailTempReset.data.authenticated).toBe(true)
      expect(applyFailTempReset.data.canRetryApplyNewPassword).toBe(true)
    }
    const followUpChange = await xmBackend.account.changePassword({
      useResetTemporaryCredential: true,
      newPassword: 'RetryFinal9!',
    })
    expect(followUpChange.ok && followUpChange.data.changed).toBe(true)
    expect(followUpChange.ok && followUpChange.data.requiresRelogin).toBe(false)

    await xmBackend.account.sendPasswordResetCode({ email: 'demo@example.com' })
    xmBackend.mockAccount.setNextFailure('resetPasswordApplyNewPassword', 'PASSWORD_CHANGE_UNCONFIRMED')
    const applyFailUnknownReset = await xmBackend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'UnknownApply9!',
    })
    expect(applyFailUnknownReset.ok && applyFailUnknownReset.data.status).toBe('newPasswordApplyFailed')
    if (applyFailUnknownReset.ok && applyFailUnknownReset.data.status === 'newPasswordApplyFailed') {
      expect(applyFailUnknownReset.data.activeCredentialKind).toBe('unknown')
      expect(applyFailUnknownReset.data.authenticated).toBe(false)
      expect(applyFailUnknownReset.data.canRetryApplyNewPassword).toBe(false)
    }
    observedOutputs.push(okReset, twoFaReset, twoFaResetConfirm, applyFailTempReset, followUpChange, applyFailUnknownReset)

    // 8d. 记住口令（全链路零明文跨 IPC）与登录设备管理（查看、踢非当前设备、批量踢、踢当前设备失效、历史账号返回 UNSUPPORTED）
    const remLogin = await xmBackend.account.login({
      identifier: 'team@example.com',
      loginPassword: 'Pass1234!',
      rememberLogin: true,
    })
    expect(remLogin.ok && remLogin.data.status).toBe('authenticated')
    const remSnap = await xmBackend.account.getRememberedLogin()
    expect(remSnap.ok && remSnap.data).toEqual({
      identifier: 'team@example.com',
      hasStoredCredential: true,
    })
    await xmBackend.account.logout()
    const storedRelogin = await xmBackend.account.login({ useStoredCredential: true })
    expect(storedRelogin.ok && storedRelogin.data.status === 'authenticated' && storedRelogin.data.session.lease?.userId).toBe(10002)
    const clearedRem = await xmBackend.account.clearRememberedLogin()
    expect(clearedRem.ok && clearedRem.data.cleared).toBe(true)
    const emptyRemSnap = await xmBackend.account.getRememberedLogin()
    expect(emptyRemSnap.ok && emptyRemSnap.data).toEqual({
      identifier: null,
      hasStoredCredential: false,
    })
    const missingStoredLogin = await xmBackend.account.login({ useStoredCredential: true })
    expect(!missingStoredLogin.ok && missingStoredLogin.error.code).toBe('INVALID_CREDENTIALS')

    const apiDevicesUnsupported = await apiBackend.account.listLoginDevices()
    expect(!apiDevicesUnsupported.ok && apiDevicesUnsupported.error.code).toBe('UNSUPPORTED')
    const apiRevokeUnsupported = await apiBackend.account.revokeLoginDevice({ deviceSessionId: 'dev-any' })
    expect(!apiRevokeUnsupported.ok && apiRevokeUnsupported.error.code).toBe('UNSUPPORTED')
    const apiRevokeOtherUnsupported = await apiBackend.account.revokeOtherLoginDevices()
    expect(!apiRevokeOtherUnsupported.ok && apiRevokeOtherUnsupported.error.code).toBe('UNSUPPORTED')

    const devicesRes = await xmBackend.account.listLoginDevices()
    expect(devicesRes.ok && devicesRes.data.length).toBeGreaterThanOrEqual(2)
    if (devicesRes.ok) {
      const currentDev = devicesRes.data.find((d) => d.current)
      const otherDev = devicesRes.data.find((d) => !d.current)
      expect(Boolean(currentDev && otherDev)).toBe(true)
      const missingDevRes = await xmBackend.account.revokeLoginDevice({ deviceSessionId: 'dev-non-existent' })
      expect(!missingDevRes.ok && missingDevRes.error.code).toBe('LOGIN_DEVICE_NOT_FOUND')
      if (otherDev) {
        const revokeOtherOne = await xmBackend.account.revokeLoginDevice({ deviceSessionId: otherDev.deviceSessionId })
        expect(revokeOtherOne.ok && !revokeOtherOne.data.current).toBe(true)
        expect(xmBackend.getLease()?.userId).toBe(10002)
      }
      const revokeRestOthers = await xmBackend.account.revokeOtherLoginDevices()
      expect(revokeRestOthers.ok && revokeRestOthers.data.revokedCount).toBeGreaterThanOrEqual(0)
      if (currentDev) {
        const revBeforeCurrentRevoke = xmBackend.getLease()?.sessionRevision ?? 0
        const revokeCurrent = await xmBackend.account.revokeLoginDevice({ deviceSessionId: currentDev.deviceSessionId })
        expect(revokeCurrent.ok && revokeCurrent.data.current).toBe(true)
        expect(revokeCurrent.ok && revokeCurrent.data.sessionRevision).toBeGreaterThan(revBeforeCurrentRevoke)
        expect(xmBackend.getLease()).toBeNull()
        const afterRevokeSess = await xmBackend.account.getSession()
        expect(afterRevokeSess.ok && afterRevokeSess.data.expiredNotice?.reason).toBe('sessionRevoked')
      }
    }
    observedOutputs.push(remSnap, storedRelogin, clearedRem, emptyRemSnap, devicesRes)

    // 9. 退出登录（先切入有效账号再退出）
    xmBackend.mockAccount.setSavedAccountExpired('saved-xm-10002', false)
    const loggedInOther = await xmBackend.account.switchSavedAccount({ savedAccountId: 'saved-xm-10002' })
    expect(loggedInOther.ok).toBe(true)
    const logoutRes = await xmBackend.account.logout()
    expect(logoutRes.ok && logoutRes.data.loggedOut).toBe(true)
    expect(xmBackend.getLease()).toBeNull()

    // 10. I3 红线核查：全量返回体与事件绝对不含明文密码、临时重置密码或验证码
    const serialized = JSON.stringify({ observedOutputs, xmEvents })
    for (const secretInput of [
      'Pass1234!',
      'NewPass999!',
      'TempUnconfirmed1!',
      'RegPass999!',
      'WrongPassword!',
      'ResetNew9!',
      'ResetTwoFa9!',
      'TempResetFail9!',
      'RetryApply9!',
      'RetryFinal9!',
      'UnknownApply9!',
      apiMaxAllowed,
      '123456',
      '654321',
      '888666',
      'Reset#',
    ]) {
      expect(serialized.includes(secretInput)).toBe(false)
    }
  })

  it('account 2660-9 & 2660-10: tracks pendingNewPasswordSetup across 2FA apply failure, changePassword, switchSavedAccount & logout', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
    const events: AccountDomainEvent[] = []
    backend.account.subscribe((ev) => events.push(ev))

    // 2660-9：同一在线账号重置时临时登录失败，必须令当前会话失效并发出明确提示、不可再以原密码或旧链接重试
    await backend.account.sendPasswordResetCode({ email: 'demo@example.com' })
    backend.mockAccount.setNextFailure('resetPasswordTempLogin', 'NETWORK_ERROR')
    const sameUserTempFail = await backend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'NextFailPass9!',
    })
    expect(sameUserTempFail.ok).toBe(true)
    if (sameUserTempFail.ok && sameUserTempFail.data.status === 'newPasswordApplyFailed') {
      expect(sameUserTempFail.data.activeCredentialKind).toBe('temporary')
      expect(sameUserTempFail.data.authenticated).toBe(false)
      expect(sameUserTempFail.data.canRetryApplyNewPassword).toBe(false)
      expect(sameUserTempFail.data.session?.authenticated).toBe(false)
      expect(sameUserTempFail.data.session?.pendingNewPasswordSetup).toBe(false)
      expect(sameUserTempFail.data.customerMessage).toBe('原密码已失效，新密码还没有设置成功，请重新获取重置邮件。')
    } else {
      throw new Error('expected same-user temp login failure to return newPasswordApplyFailed')
    }
    expect(events.some((ev) => ev.type === 'session-expired')).toBe(true)
    const oldLoginRejected = await backend.account.login({ identifier: 'demo@example.com', loginPassword: 'Pass1234!' })
    expect(!oldLoginRejected.ok && oldLoginRejected.error.code).toBe('INVALID_CREDENTIALS')
    const sameLinkReuse = await backend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'NextFailPass9!',
    })
    expect(!sameLinkReuse.ok && sameLinkReuse.error.code).toBe('EMAIL_CODE_INVALID')

    // 2660-10（a）：2FA 通过后 resetPasswordApplyNewPassword 失败 -> getSession 与 session-changed 均带 pendingNewPasswordSetup: true -> changePassword 后清零并发 session-changed
    events.length = 0
    await backend.account.sendPasswordResetCode({ email: '2fa@example.com' })
    const twoFaInit = await backend.account.resetPassword({
      email: '2fa@example.com',
      resetInput: '您好，您的重置口令：888666',
      newLoginPassword: 'TwoFaTarget9!',
    })
    expect(twoFaInit.ok && twoFaInit.data.status).toBe('needs-two-factor')
    backend.mockAccount.setNextFailure('resetPasswordApplyNewPassword', 'SERVER_ERROR')
    const twoFaPartial = await backend.account.submitTwoFactorCode({ twoFactorCode: '123456' })
    expect(!twoFaPartial.ok).toBe(true)

    const partialSess = await backend.account.getSession()
    expect(partialSess.ok && partialSess.data.authenticated).toBe(true)
    expect(partialSess.ok && partialSess.data.pendingNewPasswordSetup).toBe(true)
    const lastChangedAfter2fa = [...events].reverse().find((ev) => ev.type === 'session-changed')
    expect(
      lastChangedAfter2fa?.type === 'session-changed' &&
        lastChangedAfter2fa.session.authenticated &&
        lastChangedAfter2fa.session.pendingNewPasswordSetup,
    ).toBe(true)

    events.length = 0
    const finishSetup = await backend.account.changePassword({
      useResetTemporaryCredential: true,
      newPassword: 'CompletedSetup9!',
    })
    expect(finishSetup.ok && finishSetup.data.changed && !finishSetup.data.requiresRelogin).toBe(true)
    const clearedEvent = [...events].reverse().find((ev) => ev.type === 'session-changed')
    expect(
      clearedEvent?.type === 'session-changed' &&
        clearedEvent.session.authenticated &&
        clearedEvent.session.pendingNewPasswordSetup === false,
    ).toBe(true)
    const afterSetupSess = await backend.account.getSession()
    expect(afterSetupSess.ok && afterSetupSess.data.pendingNewPasswordSetup).toBe(false)

    // 2660-10（b）：switchSavedAccount 必须清零 pendingNewPasswordSetup 并广播 false
    await backend.account.sendPasswordResetCode({ email: 'demo@example.com' })
    backend.mockAccount.setNextFailure('resetPasswordApplyNewPassword', 'SERVER_ERROR')
    const partialDemo = await backend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'TempDemo9!',
    })
    expect(partialDemo.ok && partialDemo.data.status === 'newPasswordApplyFailed' && partialDemo.data.session?.pendingNewPasswordSetup).toBe(true)

    events.length = 0
    const switched = await backend.account.switchSavedAccount({ savedAccountId: 'saved-xm-10002' })
    expect(switched.ok && switched.data.pendingNewPasswordSetup === false).toBe(true)
    const switchedEvent = [...events].reverse().find((ev) => ev.type === 'session-changed')
    expect(switchedEvent?.type === 'session-changed' && switchedEvent.session.pendingNewPasswordSetup === false).toBe(true)
    const switchedBack = await backend.account.switchSavedAccount({ savedAccountId: 'saved-xm-10001' })
    expect(switchedBack.ok && switchedBack.data.pendingNewPasswordSetup === false).toBe(true)

    // 2660-10（c）：logout 必须清零 pendingNewPasswordSetup 并广播 false
    await backend.account.sendPasswordResetCode({ email: 'demo@example.com' })
    backend.mockAccount.setNextFailure('resetPasswordApplyNewPassword', 'SERVER_ERROR')
    const partialForLogout = await backend.account.resetPassword({
      email: 'demo@example.com',
      resetInput: 'https://example.test/reset?token=888666',
      newLoginPassword: 'TempLogout9!',
    })
    expect(partialForLogout.ok && partialForLogout.data.status === 'newPasswordApplyFailed' && partialForLogout.data.session?.pendingNewPasswordSetup).toBe(true)

    events.length = 0
    const logoutRes = await backend.account.logout()
    expect(logoutRes.ok && logoutRes.data.loggedOut).toBe(true)
    const logoutEvent = [...events].reverse().find((ev) => ev.type === 'session-changed')
    expect(logoutEvent?.type === 'session-changed' && logoutEvent.session.pendingNewPasswordSetup === false).toBe(true)
    const afterLogoutSess = await backend.account.getSession()
    expect(afterLogoutSess.ok && afterLogoutSess.data.pendingNewPasswordSetup === false).toBe(true)
  })

  it('account & firstRun 2660-11: uses customer-facing wording free of 口令, 凭据, and 明确回执 across success and failure copy', async () => {
    const xm = createMockUiBackend({ scenario: 'unauthenticated', siteId: 'xm', platform: 'windows' })
    const api = createMockUiBackend({ scenario: 'unauthenticated', siteId: 'api', platform: 'windows' })
    const linux = createMockUiBackend({ scenario: 'unauthenticated', siteId: 'xm', platform: 'linux' })
    const messages: string[] = []
    xm.account.subscribe((ev) => {
      if (ev.type === 'session-expired') messages.push(ev.notice.customerMessage)
    })
    const collectMessage = (res: {
      readonly ok: boolean
      readonly data?: unknown
      readonly error?: { readonly customerMessage?: string }
    }) => {
      if (res.ok && res.data && typeof res.data === 'object' && 'customerMessage' in res.data) {
        const msg = (res.data as { customerMessage?: unknown }).customerMessage
        if (typeof msg === 'string') messages.push(msg)
      }
      if (!res.ok && res.error?.customerMessage) messages.push(res.error.customerMessage)
    }

    collectMessage(await xm.account.login({}))
    collectMessage(await xm.account.login({ identifier: 'bad', loginPassword: '' }))
    collectMessage(await xm.account.login({ identifier: 'demo@example.com', loginPassword: 'WrongPassword1!' }))
    collectMessage(await xm.account.login({ useStoredCredential: true }))
    await xm.account.login({ identifier: 'demo@example.com', loginPassword: 'Pass1234!', rememberLogin: true })
    collectMessage(await xm.account.login({ useStoredCredential: true, identifier: 'other@example.com' }))
    collectMessage(await linux.account.login({ useStoredCredential: true }))
    collectMessage(await linux.account.getRememberedLogin())
    collectMessage(await linux.account.clearRememberedLogin())

    collectMessage(await xm.account.submitTwoFactorCode({ twoFactorCode: '123456' }))
    collectMessage(await xm.account.login({ identifier: '2fa@example.com', loginPassword: 'Pass1234!' }))
    xm.mockAccount.expirePendingTwoFactor()
    collectMessage(await xm.account.submitTwoFactorCode({ twoFactorCode: '123456' }))

    xm.mockAccount.setRejectRegisteredEmailCode(true)
    collectMessage(await xm.account.sendRegistrationCode({ email: 'demo@example.com' }))
    collectMessage(await xm.account.register({ username: '', email: 'bad', registerPassword: '' }))
    collectMessage(await xm.account.register({ username: 'fresh', email: 'fresh@example.com', registerPassword: 'short' }))

    collectMessage(await api.account.sendPasswordResetCode({ email: 'legacy@example.com' }))
    collectMessage(await xm.account.sendPasswordResetCode({ email: 'demo@example.com' }))
    collectMessage(await api.account.resetPassword({ email: 'legacy@example.com', resetInput: '888666', newLoginPassword: 'NewPass12!' }))
    collectMessage(await xm.account.resetPassword({ email: '', resetInput: '', newLoginPassword: '' }))
    collectMessage(await xm.account.resetPassword({ email: 'demo@example.com', resetInput: '888666', newLoginPassword: 'short' }))
    collectMessage(await xm.account.resetPassword({ email: 'demo@example.com', resetInput: 'no token here', newLoginPassword: 'NewPass12!' }))
    collectMessage(await xm.account.resetPassword({ email: 'demo@example.com', resetInput: '000000', newLoginPassword: 'NewPass12!' }))

    xm.mockAccount.setNextFailure('resetPasswordTempLogin', 'NETWORK_ERROR')
    collectMessage(await xm.account.resetPassword({ email: 'demo@example.com', resetInput: '888666', newLoginPassword: 'NewPass12!' }))
    await xm.account.sendPasswordResetCode({ email: 'demo@example.com' })
    xm.mockAccount.setNextFailure('resetPasswordApplyNewPassword', 'PASSWORD_CHANGE_UNCONFIRMED')
    collectMessage(await xm.account.resetPassword({ email: 'demo@example.com', resetInput: '888666', newLoginPassword: 'NewPass12!' }))
    await xm.account.sendPasswordResetCode({ email: 'demo@example.com' })
    xm.mockAccount.setNextFailure('resetPasswordApplyNewPassword', 'SESSION_EXPIRED')
    collectMessage(await xm.account.resetPassword({ email: 'demo@example.com', resetInput: '888666', newLoginPassword: 'NewPass12!' }))
    await xm.account.sendPasswordResetCode({ email: 'demo@example.com' })
    xm.mockAccount.setNextFailure('resetPasswordApplyNewPassword', 'SERVER_ERROR')
    collectMessage(await xm.account.resetPassword({ email: 'demo@example.com', resetInput: '888666', newLoginPassword: 'NewPass12!' }))

    collectMessage(await xm.account.changePassword({ useResetTemporaryCredential: true, newPassword: 'ChangeViaTemp1!' }))
    collectMessage(await xm.account.changePassword({ useResetTemporaryCredential: true, newPassword: 'ChangeViaTemp2!' }))
    collectMessage(await xm.account.changePassword({ currentPassword: 'ChangeViaTemp1!', newPassword: 'short' }))
    collectMessage(await xm.account.changePassword({ currentPassword: 'WrongCurrent1!', newPassword: 'NextPass1!' }))
    xm.mockAccount.setNextFailure('changePassword', 'PASSWORD_CHANGE_UNCONFIRMED')
    collectMessage(await xm.account.changePassword({ currentPassword: 'ChangeViaTemp1!', newPassword: 'NextPass1!' }))
    collectMessage(await xm.account.changePassword({ currentPassword: 'ChangeViaTemp1!', newPassword: 'NextPass1!' }))
    collectMessage(await xm.account.reauthenticate({ loginPassword: '' }))
    collectMessage(await xm.account.reauthenticate({ loginPassword: 'WrongPassword!' }))
    await xm.account.reauthenticate({ loginPassword: 'ChangeViaTemp1!' })
    collectMessage(await xm.account.changePassword({ currentPassword: 'ChangeViaTemp1!', newPassword: 'ChangeSuccess1!' }))
    xm.mockAccount.setCapabilitiesOverride({ supportsChangePassword: false })
    collectMessage(await xm.account.changePassword({ currentPassword: 'ChangeSuccess1!', newPassword: 'AnotherPass1!' }))
    xm.mockAccount.setCapabilitiesOverride(null)
    await xm.account.sendPasswordResetCode({ email: 'demo@example.com' })
    collectMessage(await xm.account.resetPassword({ email: 'demo@example.com', resetInput: '888666', newLoginPassword: 'ResetDone1!' }))
    collectMessage(await xm.account.updateDisplayName({ displayName: 'sk-leak-check' }))

    await api.account.login({ identifier: 'legacy@example.com', loginPassword: 'Pass1234!' })
    collectMessage(await api.account.changePassword({ currentPassword: 'Pass1234!', newPassword: 'ApiChanged1!' }))

    const readyBackend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
    readyBackend.mockFirstRun.configureCustomerProfile({ customerKind: 'returning', upgradedFromVersion: '0.2.27' })
    const firstRunSnap = await readyBackend.firstRun.getState()
    expect(firstRunSnap.ok).toBe(true)
    if (firstRunSnap.ok) {
      expect(firstRunSnap.data.upgradeNotice.relocationLinks.length).toBeGreaterThan(0)
      for (const link of firstRunSnap.data.upgradeNotice.relocationLinks) {
        messages.push(link.label, link.displayLocation)
      }
    }

    expect(messages.length).toBeGreaterThan(20)
    for (const msg of messages) {
      expect(msg).not.toMatch(/口令|凭据|明确回执/)
    }
  })

  it('firstRun: enforces #2655 4-tier/new-customer fallback, UAC gate, single-slot pending send, machine-wide upgrade notice & artifact guard', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
    const events: FirstRunDomainEvent[] = []
    backend.firstRun.subscribe((ev) => events.push(ev))

    // 1. 老客户 #2655 规则：显式选择的工具即使未装也必须保留且不自动下载，只在旁提示安装；最近用过未装则跳过顺延
    backend.mockFirstRun.configureCustomerProfile({
      customerKind: 'returning',
      explicitDefaultProviderId: 'claude',
      providerAvailabilityOverrides: { claude: 'not-installed', dsh: 'ready', codex: 'ready' },
      upgradedFromVersion: '0.2.27',
    })
    const resExplicitUninstalled = await backend.firstRun.getDefaultToolResolution()
    expect(resExplicitUninstalled.ok).toBe(true)
    if (!resExplicitUninstalled.ok) return
    expect(resExplicitUninstalled.data.effectiveProviderId).toBe('claude')
    expect(resExplicitUninstalled.data.resolutionTier).toBe('returning-explicit-uninstalled-awaiting-install')
    expect(resExplicitUninstalled.data.autoInstallAllowed).toBe(false)
    expect(resExplicitUninstalled.data.showInstallAction).toBe(true)
    const explicitInstallFirst = await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
    expect(explicitInstallFirst.ok && explicitInstallFirst.data.phase).toBe('installing-tool')
    const explicitInstallSecond = await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
    expect(!explicitInstallSecond.ok && explicitInstallSecond.error.code).toBe('INSTALL_ALREADY_RUNNING')
    backend.mockFirstRun.setInstallState({ phase: 'idle', requiresElevationConfirmation: false })

    // 最近用过未装（codex 未装），无显式指定 -> 跳过第2阶顺延到第3阶已装工具
    backend.mockFirstRun.configureCustomerProfile({
      customerKind: 'returning',
      explicitDefaultProviderId: null,
      lastUsedProviderId: 'codex',
      providerAvailabilityOverrides: { codex: 'not-installed', claude: 'ready', dsh: 'not-installed' },
      upgradedFromVersion: '0.2.27',
    })
    const resSkipRecent = await backend.firstRun.getDefaultToolResolution()
    expect(resSkipRecent.ok).toBe(true)
    if (!resSkipRecent.ok) return
    expect(resSkipRecent.data.effectiveProviderId).toBe('claude')
    expect(resSkipRecent.data.resolutionTier).toBe('returning-installed-ready')
    expect(resSkipRecent.data.autoInstallAllowed).toBe(false)

    // 新客户 dsh 未配置且有已装可用工具 -> 新客户二阶回落（按目录顺位首选 codex；若 codex 未装则回落 claude）
    backend.mockFirstRun.configureCustomerProfile({
      customerKind: 'new',
      providerAvailabilityOverrides: { dsh: 'not-configured', codex: 'ready', claude: 'ready' },
      upgradedFromVersion: null,
    })
    const resNewFallback = await backend.firstRun.getDefaultToolResolution()
    expect(resNewFallback.ok && resNewFallback.data.resolutionTier).toBe('new-fallback-ready')
    expect(resNewFallback.ok && resNewFallback.data.effectiveProviderId).toBe('codex')

    // 2. 新客户唯一默认工具未装 + Windows UAC 提权前确认闸门 + 单槽待发送（编辑中绝不抢发）
    backend.mockFirstRun.configureCustomerProfile({
      customerKind: 'new',
      providerAvailabilityOverrides: { dsh: 'not-installed', claude: 'not-installed', codex: 'not-installed' },
      upgradedFromVersion: '0.2.19',
    })
    const initialSnap = await backend.firstRun.getState()
    expect(initialSnap.ok && initialSnap.data.homeInputReady).toBe(true)
    expect(initialSnap.ok && initialSnap.data.defaultTool.autoInstallAllowed).toBe(true)

    backend.mockFirstRun.requireElevationBeforeInstall()
    const deniedInstall = await backend.firstRun.retryDefaultToolInstall()
    expect(!deniedInstall.ok && deniedInstall.error.code).toBe('ELEVATION_CONFIRMATION_REQUIRED')
    const confirmedInstall = await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
    expect(confirmedInstall.ok && confirmedInstall.data.phase).toBe('installing-tool')

    // 第1条进单槽，第2条被拒
    const queued = await backend.firstRun.enqueuePendingSend({
      text: '第一版需求草稿',
      skillIds: ['plan'],
    })
    expect(queued.ok && queued.data.phase).toBe('queued-for-install')
    const pendingId = queued.ok ? queued.data.pendingSendId! : ''
    const busyQueue = await backend.firstRun.enqueuePendingSend({ text: '插队第二条' })
    expect(!busyQueue.ok && busyQueue.error.code).toBe('PENDING_SEND_SLOT_OCCUPIED')

    // 安装失败暂停，重装恢复
    backend.mockFirstRun.failInstall('network')
    expect(backend.mockFirstRun.getPendingSendPhase()).toBe('paused-on-install-failed')
    await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
    expect(backend.mockFirstRun.getPendingSendPhase()).toBe('queued-for-install')

    // 客户点修改 -> 安装完成期间绝不抢发 -> 提交修改后立即发出
    const editing = await backend.firstRun.beginEditPendingSend({ pendingSendId: pendingId })
    expect(editing.ok && editing.data.phase).toBe('editing')
    await backend.mockFirstRun.completeInstall()
    expect(backend.mockFirstRun.getDispatchCount()).toBe(0)
    expect(backend.mockFirstRun.getPendingSendPhase()).toBe('editing')

    const committed = await backend.firstRun.commitEditPendingSend({
      pendingSendId: pendingId,
      text: '修改定稿后发送',
    })
    expect(committed.ok && committed.data.phase).toBe('dispatched')
    expect(backend.mockFirstRun.getDispatchCount()).toBe(1)
    if (committed.ok && committed.data.dispatchedConversationId) {
      const convRes = await backend.chat.getConversation({ conversationId: committed.data.dispatchedConversationId })
      expect(convRes.ok && convRes.data.messages[0]?.content).toBe('修改定稿后发送')
    }

    // 撤回流程
    backend.mockFirstRun.setInstallState({ phase: 'installing-tool', requiresElevationConfirmation: false })
    const queued2 = await backend.firstRun.enqueuePendingSend({ text: '待撤回消息' })
    expect(queued2.ok).toBe(true)
    const withdrawn = await backend.firstRun.withdrawPendingSend({
      pendingSendId: queued2.ok ? queued2.data.pendingSendId! : '',
    })
    expect(withdrawn.ok && withdrawn.data.returnedDraft.text).toBe('待撤回消息')
    expect(backend.mockFirstRun.getPendingSendPhase()).toBe('none')

    // 编辑待发送只改文本且未传 attachmentIds 时，保留原附件编号并支持空白文本凭附件提交
    const queuedKeepAtt = await backend.firstRun.enqueuePendingSend({
      text: '带附件初始稿',
      attachmentIds: ['att-keep-1'],
    })
    expect(queuedKeepAtt.ok).toBe(true)
    const editingKeepAtt = await backend.firstRun.beginEditPendingSend({
      pendingSendId: queuedKeepAtt.ok ? queuedKeepAtt.data.pendingSendId! : '',
    })
    expect(editingKeepAtt.ok && editingKeepAtt.data.phase).toBe('editing')
    const committedKeepAtt = await backend.firstRun.commitEditPendingSend({
      pendingSendId: queuedKeepAtt.ok ? queuedKeepAtt.data.pendingSendId! : '',
      text: '   ',
    })
    expect(committedKeepAtt.ok && committedKeepAtt.data.draft?.attachmentIds).toEqual(['att-keep-1'])
    expect(committedKeepAtt.ok && committedKeepAtt.data.phase).toBe('queued-for-install')
    const cleanedKeepAtt = await backend.firstRun.withdrawPendingSend({
      pendingSendId: queuedKeepAtt.ok ? queuedKeepAtt.data.pendingSendId! : '',
    })
    expect(cleanedKeepAtt.ok && cleanedKeepAtt.data.returnedDraft.attachmentIds).toEqual(['att-keep-1'])
    expect(backend.mockFirstRun.getPendingSendPhase()).toBe('none')

    // 3. 整机一次性旧版升级提示（动态写入 rollbackTargetVersion，避免硬编码重复）：A 关掉后切 B 再切回 A 均不复现
    const stateA1 = await backend.firstRun.getState()
    expect(stateA1.ok && stateA1.data.upgradeNotice.visible).toBe(true)
    expect(stateA1.ok && stateA1.data.upgradeNotice.rollbackTargetVersion).toBe('0.2.28')
    expect(stateA1.ok && stateA1.data.upgradeNotice.customerMessage).toContain('0.2.19')
    expect(stateA1.ok && stateA1.data.upgradeNotice.customerMessage).toContain('0.2.28')
    backend.mockFirstRun.configureCustomerProfile({
      customerKind: 'new',
      providerAvailabilityOverrides: { dsh: 'not-installed', claude: 'not-installed', codex: 'not-installed' },
      upgradedFromVersion: '0.2.27',
      rollbackTargetVersion: '0.2.25',
    })
    const stateCustomTarget = await backend.firstRun.getState()
    expect(stateCustomTarget.ok && stateCustomTarget.data.upgradeNotice.rollbackTargetVersion).toBe('0.2.25')
    expect(stateCustomTarget.ok && stateCustomTarget.data.upgradeNotice.customerMessage).toContain('0.2.27')
    expect(stateCustomTarget.ok && stateCustomTarget.data.upgradeNotice.customerMessage).toContain('0.2.25')
    const dismissed = await backend.firstRun.dismissUpgradeNotice({ reason: 'acknowledged' })
    expect(dismissed.ok && dismissed.data.seen && !dismissed.data.visible).toBe(true)
    const dismissAgain = await backend.firstRun.dismissUpgradeNotice()
    expect(!dismissAgain.ok && dismissAgain.error.code).toBe('UPGRADE_NOTICE_NOT_AVAILABLE')

    backend.switchAccount({ siteId: 'xm', userId: 10002, sessionRevision: 99 })
    const stateB = await backend.firstRun.getState()
    expect(stateB.ok && stateB.data.upgradeNotice.seen && !stateB.data.upgradeNotice.visible).toBe(true)
    backend.switchAccount({ siteId: 'xm', userId: 10001, sessionRevision: 100 })
    const stateA2 = await backend.firstRun.getState()
    expect(stateA2.ok && stateA2.data.upgradeNotice.seen && !stateA2.data.upgradeNotice.visible).toBe(true)

    // 4. openArtifact 不透明编号与安全降级
    backend.mockFirstRun.registerArtifact({
      fileRefId: 'ref-script-1',
      conversationId: 'conv-art-1',
      kind: 'workspace-file',
      displayName: 'run.ps1',
      relativeLocationLabel: '脚本目录',
      changeType: 'created',
      isExecutableScript: true,
    })
    backend.mockFirstRun.registerArtifact(
      {
        fileRefId: 'ref-unsafe-link',
        conversationId: 'conv-art-1',
        kind: 'workspace-file',
        displayName: 'bad-link.md',
        relativeLocationLabel: '输出目录',
        changeType: 'generated',
        isExecutableScript: false,
      },
      { unsafeLink: true },
    )
    const badPathArg = await backend.firstRun.openArtifact({
      conversationId: 'conv-art-1',
      fileRefId: 'C:\\Windows\\system32\\cmd.exe',
      action: 'open-file',
    })
    expect(!badPathArg.ok && badPathArg.error.code).toBe('INVALID_INPUT')
    const scriptOpen = await backend.firstRun.openArtifact({
      conversationId: 'conv-art-1',
      fileRefId: 'ref-script-1',
      action: 'open-file',
    })
    expect(scriptOpen.ok && scriptOpen.data.downgradedToReveal && scriptOpen.data.executedAction === 'reveal-in-folder').toBe(true)
    const unsafeOpen = await backend.firstRun.openArtifact({
      conversationId: 'conv-art-1',
      fileRefId: 'ref-unsafe-link',
      action: 'open-file',
    })
    expect(!unsafeOpen.ok && unsafeOpen.error.code).toBe('ARTIFACT_UNSAFE_LINK')
    expect(events.some((ev) => ev.type === 'pending-send-changed')).toBe(true)
  })

  it('chat: supports per-model fastMode, provider-specific compaction, 5-state voice input & Nova missing-ask permission fallback', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
    const chatEvents: ChatDomainEvent[] = []
    backend.chat.subscribe((ev) => chatEvents.push(ev))

    // 1. 快速档能力与切模型自动归零
    const claudeOpts = await backend.chat.getProviderOptions({ providerId: 'claude' })
    const dshOpts = await backend.chat.getProviderOptions({ providerId: 'dsh' })
    expect(claudeOpts.ok && claudeOpts.data.fastModeSupport.supported).toBe(true)
    expect(claudeOpts.ok && claudeOpts.data.compactionSupport).toEqual({
      supported: true,
      supportsCustomInstructions: true,
    })
    expect(dshOpts.ok && dshOpts.data.fastModeSupport.supported).toBe(false)
    expect(dshOpts.ok && dshOpts.data.selectedFastMode).toBeNull()
    expect(dshOpts.ok && dshOpts.data.compactionSupport).toEqual({ supported: false })

    const dshFastReject = await backend.chat.createConversation({ providerId: 'dsh', fastMode: true })
    expect(!dshFastReject.ok && dshFastReject.error.code).toBe('FAST_MODE_UNSUPPORTED')
    const haikuFastReject = await backend.chat.createConversation({
      providerId: 'claude',
      modelId: 'claude-haiku-4-5',
      fastMode: true,
    })
    expect(!haikuFastReject.ok && haikuFastReject.error.code).toBe('FAST_MODE_UNSUPPORTED')

    const claudeFastConv = await backend.chat.createConversation({
      providerId: 'claude',
      modelId: 'claude-sonnet-4-6',
      fastMode: true,
    })
    expect(claudeFastConv.ok && claudeFastConv.data.fastMode).toBe(true)
    if (!claudeFastConv.ok) return
    const switchedToHaiku = await backend.chat.updateConversationOptions({
      conversationId: claudeFastConv.data.conversationId,
      modelId: 'claude-haiku-4-5',
    })
    expect(switchedToHaiku.ok && switchedToHaiku.data.selectedFastMode).toBe(false)

    // 2. 手动压缩上下文（Claude 含/不含指令，Codex 仅无指令，DSH 不支持，运行中拦截）
    const dshConv = await backend.chat.createConversation({ providerId: 'dsh' })
    expect(dshConv.ok).toBe(true)
    if (dshConv.ok) {
      const dshCompact = await backend.chat.compactContext({ conversationId: dshConv.data.conversationId })
      expect(!dshCompact.ok && dshCompact.error.code).toBe('COMPACTION_UNSUPPORTED')
    }
    const codexInstrCompact = await backend.chat.compactContext({
      conversationId: 'conv-ready-codex',
      instructions: '只保留结论',
    })
    expect(!codexInstrCompact.ok && codexInstrCompact.error.code).toBe('COMPACTION_INSTRUCTIONS_UNSUPPORTED')
    const codexOkCompact = await backend.chat.compactContext({ conversationId: 'conv-ready-codex' })
    expect(codexOkCompact.ok && codexOkCompact.data.compacted).toBe(true)
    if (codexOkCompact.ok) {
      expect(codexOkCompact.data.tokensBefore).toBe(32_000)
      expect(codexOkCompact.data.tokensAfter!).toBeLessThan(32_000)
    }
    const claudeInstrCompact = await backend.chat.compactContext({
      conversationId: 'conv-ready-claude',
      instructions: '保留发布核对步骤',
    })
    expect(claudeInstrCompact.ok && claudeInstrCompact.data.compacted).toBe(true)

    await backend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: claudeFastConv.data.conversationId, text: '执行任务' })
    const busyCompact = await backend.chat.compactContext({ conversationId: claudeFastConv.data.conversationId })
    expect(!busyCompact.ok && busyCompact.error.code).toBe('TURN_ALREADY_RUNNING')
    await backend.flushTurns()

    // 3. 语音输入 5 态完整流转、语音包大小、取消下载与打开系统麦克风设置（Small 5）
    expect([...CHAT_VOICE_INPUT_STATES]).toEqual([
      'not-downloaded',
      'downloading',
      'no-microphone-permission',
      'ready',
      'listening',
    ])
    const vInit = await backend.chat.getVoiceInputState()
    expect(vInit.ok && vInit.data.state).toBe('not-downloaded')
    expect(vInit.ok && vInit.data.modelSizeBytes).toBeGreaterThan(0)
    expect(vInit.ok && Boolean(vInit.data.modelSizeLabel)).toBe(true)
    const cancelWhenIdle = await backend.chat.cancelVoiceModelDownload()
    expect(cancelWhenIdle.ok && !cancelWhenIdle.data.cancelled).toBe(true)
    const startWithoutModel = await backend.chat.startVoiceInput()
    expect(!startWithoutModel.ok && startWithoutModel.error.code).toBe('VOICE_MODEL_NOT_DOWNLOADED')

    backend.mockChat.setVoiceInputState('downloading', { downloadProgressPercent: 40 })
    const dlWhileDownloading = await backend.chat.downloadVoiceModel()
    expect(!dlWhileDownloading.ok && dlWhileDownloading.error.code).toBe('VOICE_MODEL_DOWNLOADING')
    const cancelDownloading = await backend.chat.cancelVoiceModelDownload()
    expect(cancelDownloading.ok && cancelDownloading.data.cancelled).toBe(true)
    expect(cancelDownloading.ok && cancelDownloading.data.snapshot.state).toBe('not-downloaded')

    backend.mockChat.setVoiceInputState('no-microphone-permission')
    const openMicOk = await backend.chat.openSystemMicrophoneSettings()
    expect(openMicOk.ok && openMicOk.data.opened && openMicOk.data.platform === 'windows').toBe(true)
    const startNoMic = await backend.chat.startVoiceInput()
    expect(!startNoMic.ok && startNoMic.error.code).toBe('MICROPHONE_PERMISSION_DENIED')
    backend.setScenario('failure')
    const openMicErr = await backend.chat.openSystemMicrophoneSettings()
    expect(!openMicErr.ok && openMicErr.error.code).toBe('VOICE_INPUT_UNAVAILABLE')
    backend.setScenario('ready')

    backend.mockChat.setVoiceInputState('not-downloaded')
    const dlOk = await backend.chat.downloadVoiceModel()
    expect(dlOk.ok && dlOk.data.snapshot.state).toBe('ready')
    expect(dlOk.ok && dlOk.data.snapshot.modelSizeBytes).toBeGreaterThan(0)
    backend.mockChat.setVoiceSimulatedTranscript('帮我压缩上下文并检查接口')
    const startOk = await backend.chat.startVoiceInput({ conversationId: 'conv-ready-claude' })
    expect(startOk.ok && startOk.data.snapshot.state).toBe('listening')
    const startAgain = await backend.chat.startVoiceInput()
    expect(!startAgain.ok && startAgain.error.code).toBe('VOICE_ALREADY_LISTENING')
    const stopOk = await backend.chat.stopVoiceInput({ cancel: false })
    expect(stopOk.ok && !stopOk.data.cancelled && stopOk.data.transcript).toBe('帮我压缩上下文并检查接口')
    expect(stopOk.ok && stopOk.data.snapshot.state).toBe('ready')
    const stopIdle = await backend.chat.stopVoiceInput()
    expect(!stopIdle.ok && stopIdle.error.code).toBe('VOICE_NOT_LISTENING')

    // 4. Nova 回归修正：原默认权限档位失效且工具已不含 ask 时，绝不回落至高于 ask 的 defaultMode
    const saveAcceptEdits = await backend.chat.updateDefaults({
      providerId: 'claude',
      permissionMode: 'accept-edits',
    })
    expect(saveAcceptEdits.ok && saveAcceptEdits.data.permissionMode).toBe('accept-edits')

    backend.setProviderPermissionSupportOverride('claude', {
      supported: true,
      modes: ['auto', 'full-access'],
      defaultMode: 'auto',
    })
    const missingAskDefaults = await backend.chat.getDefaults({ providerId: 'claude' })
    expect(missingAskDefaults.ok).toBe(true)
    if (missingAskDefaults.ok) {
      expect(missingAskDefaults.data.permissionMode).toBeNull()
      const permNotice = missingAskDefaults.data.missingNotices.find((n) => n.field === 'permissionMode')
      expect(permNotice?.previousValue).toBe('accept-edits')
      expect(permNotice?.fallbackValue).toBeNull()
      expect(permNotice?.customerMessage).toContain('重新选择')
    }
    const blockedCreate = await backend.chat.createConversation({ providerId: 'claude' })
    expect(!blockedCreate.ok && blockedCreate.error.code).toBe('PERMISSION_MODE_REQUIRED')
    const explicitCreate = await backend.chat.createConversation({ providerId: 'claude', permissionMode: 'auto' })
    expect(explicitCreate.ok && explicitCreate.data.permissionMode).toBe('auto')
    expect(chatEvents.some((ev) => ev.type === 'voice-input-state-changed')).toBe(true)
  })

  it('asyncGate: invalidates all in-flight third-batch requests with ACCOUNT_SWITCHED across switchAccount, switchSavedAccount, logout & changePassword', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })

    const runWithSwitchTrigger = async <T extends { ok: boolean; error?: { code: string } }>(
      startOp: () => Promise<T>,
      trigger: () => Promise<unknown> | void,
      targetBackend = backend,
    ): Promise<T> => {
      let releaseGate!: () => void
      let entered!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
      targetBackend.setAsyncGate(async () => {
        entered()
        await gatePromise
      })
      const pending = startOp()
      await enteredPromise
      targetBackend.setAsyncGate(null)
      await trigger()
      releaseGate()
      return pending
    }

    // 1. switchAccount 打断 chat.compactContext
    const r1 = await runWithSwitchTrigger(
      () => backend.chat.compactContext({ conversationId: 'conv-ready-claude' }),
      () => backend.switchAccount({ siteId: 'xm', userId: 10002, sessionRevision: 50 }),
    )
    expect(!r1.ok && r1.error?.code).toBe('ACCOUNT_SWITCHED')

    // 2. switchSavedAccount 打断 chat.downloadVoiceModel
    const r2 = await runWithSwitchTrigger(
      () => backend.chat.downloadVoiceModel(),
      () => backend.account.switchSavedAccount({ savedAccountId: 'saved-xm-10001' }),
    )
    expect(!r2.ok && r2.error?.code).toBe('ACCOUNT_SWITCHED')

    // 3. logout 打断 firstRun.getDefaultToolResolution
    const r3 = await runWithSwitchTrigger(
      () => backend.firstRun.getDefaultToolResolution(),
      () => backend.account.logout(),
    )
    expect(!r3.ok && r3.error?.code).toBe('ACCOUNT_SWITCHED')

    // 4. 历史账号确认 changePassword 强制登出并递增 sessionRevision，打断并发 updateDisplayName（星芒账号改密保活不打断）
    const apiBackend = createMockUiBackend({ scenario: 'ready', siteId: 'api', platform: 'windows' })
    const r4 = await runWithSwitchTrigger(
      () => apiBackend.account.updateDisplayName({ displayName: '并发改名' }),
      () => apiBackend.account.changePassword({ currentPassword: 'Pass1234!', newPassword: 'ConcurrentNew1!' }),
      apiBackend,
    )
    expect(!r4.ok && r4.error?.code).toBe('ACCOUNT_SWITCHED')
  })

  it('firstRun Item 1: enters dispatch-failed without faking conv-firstrun on 5 failure paths, preserves draft, blocks auto-retry, supports manual retry & keeps post-acceptance failures in turn-failed', async () => {
    const assertFailedPreservedAndNoAutoRetry = async (
      setup: (ctx: {
        backend: ReturnType<typeof createMockUiBackend>
        attachmentIds: string[]
        folderId: string
      }) => Promise<{
        expectedCode: string
        expectedActionHint?: string
        fixBeforeManualRetry: () => Promise<void>
      }>,
      initialScenario: 'ready' | 'zero-balance' = 'ready',
    ) => {
      const backend = createMockUiBackend({ scenario: initialScenario, siteId: 'xm', platform: 'windows' })
      backend.mockFirstRun.configureCustomerProfile({
        customerKind: 'returning',
        explicitDefaultProviderId: 'claude',
        providerAvailabilityOverrides: { dsh: 'ready', claude: 'not-installed', codex: 'ready' },
      })
      await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })

      const attRes = await backend.chat.selectAttachments({
        source: 'dialog',
        items: [{ kind: 'file', name: 'spec.md', sizeBytes: 128, mimeType: 'text/markdown' }],
      })
      expect(attRes.ok && attRes.data.added.length === 1).toBe(true)
      const attachmentIds = attRes.ok ? attRes.data.added.map((a) => a.attachmentId) : []

      const folderRes = await backend.chat.selectProjectFolder({ simulatedDisplayName: 'custom-project' })
      expect(folderRes.ok && Boolean(folderRes.data.folder)).toBe(true)
      const folderId = folderRes.ok && folderRes.data.folder ? folderRes.data.folder.folderId : 'default-workspace'

      const queued = await backend.firstRun.enqueuePendingSend({
        text: '务必保留全部原文与选型',
        attachmentIds,
        skillIds: ['plan'],
        folderId,
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        permissionMode: 'auto',
        interactionMode: 'plan',
        fastMode: true,
      })
      expect(queued.ok && queued.data.phase).toBe('queued-for-install')
      const pendingId = queued.ok ? queued.data.pendingSendId! : ''

      const { expectedCode, expectedActionHint, fixBeforeManualRetry } = await setup({
        backend,
        attachmentIds,
        folderId,
      })

      await backend.mockFirstRun.completeInstall()
      expect(backend.mockFirstRun.getDispatchCount()).toBe(0)
      expect(backend.mockFirstRun.getPendingSendPhase()).toBe('dispatch-failed')

      const state1 = await backend.firstRun.getState()
      expect(state1.ok).toBe(true)
      if (!state1.ok || !state1.data.pendingSend) return
      const snap = state1.data.pendingSend
      expect(snap.phase).toBe('dispatch-failed')
      expect(snap.canRetryDispatch).toBe(true)
      expect(snap.failureCode).toBe(expectedCode)
      if (expectedActionHint) {
        expect(snap.actionHint).toBe(expectedActionHint)
      }
      expect(snap.dispatchedConversationId).toBeNull()
      expect(snap.draft?.text).toBe('务必保留全部原文与选型')
      expect(snap.draft?.attachmentIds).toEqual(attachmentIds)
      expect(snap.draft?.skillIds).toEqual(['plan'])
      expect(snap.draft?.folderId).toBe(folderId)
      expect(snap.draft?.modelId).toBe('claude-sonnet-4-6')
      expect(snap.draft?.reasoningEffort).toBe('high')
      expect(snap.draft?.permissionMode).toBe('auto')
      expect(snap.draft?.interactionMode).toBe('plan')
      expect(snap.draft?.fastMode).toBe(true)

      const convListBefore = await backend.chat.listConversations()
      expect(convListBefore.ok && convListBefore.data.items.some((c) => c.conversationId.startsWith('conv-firstrun-'))).toBe(
        false,
      )

      // 再次安装完成绝不自动重发已处于 dispatch-failed 的消息
      await backend.mockFirstRun.completeInstall()
      expect(backend.mockFirstRun.getDispatchCount()).toBe(0)
      expect(backend.mockFirstRun.getPendingSendPhase()).toBe('dispatch-failed')

      // 只有客户修复后手动调用 retryDispatchPendingSend() 才会真正发出
      await fixBeforeManualRetry()
      const retried = await backend.firstRun.retryDispatchPendingSend({ pendingSendId: pendingId })
      expect(retried.ok && retried.data.phase).toBe('dispatched')
      expect(retried.ok && Boolean(retried.data.dispatchedConversationId)).toBe(true)
      expect(backend.mockFirstRun.getDispatchCount()).toBe(1)
    }

    // 1.1 余额不足（带 topup 引导；通过兑换充值恢复额度且保留全部附件与目录后再手动发出）
    await assertFailedPreservedAndNoAutoRetry(async ({ backend }) => {
      return {
        expectedCode: 'INSUFFICIENT_BALANCE',
        expectedActionHint: 'topup',
        fixBeforeManualRetry: async () => {
          const redeem = await backend.billing.topup.redeemTopupCode({ code: 'TOPUP-FIX-1' })
          expect(redeem.ok).toBe(true)
        },
      }
    }, 'zero-balance')

    // 1.2 createConversation 报错
    await assertFailedPreservedAndNoAutoRetry(async ({ backend }) => {
      backend.mockChat.setNextFailure('createConversation', {
        code: 'NETWORK_ERROR',
        customerMessage: '创建对话服务暂时不可用',
        retryable: true,
        actionHint: 'retry',
      })
      return {
        expectedCode: 'NETWORK_ERROR',
        fixBeforeManualRetry: async () => {
          backend.mockChat.setNextFailure('createConversation', null)
        },
      }
    })

    // 1.3 sendMessage 抛错（直接让 sendMessage 运行期抛出异常，验证异常被捕获进入 dispatch-failed 且不会留下空对话）
    await assertFailedPreservedAndNoAutoRetry(async ({ backend }) => {
      const chatService = backend.chat as { sendMessage: typeof backend.chat.sendMessage }
      const originalSendMessage = chatService.sendMessage
      chatService.sendMessage = async () => {
        throw new Error('simulated sendMessage runtime failure')
      }
      return {
        expectedCode: 'DISPATCH_FAILED',
        fixBeforeManualRetry: async () => {
          chatService.sendMessage = originalSendMessage
        },
      }
    })

    // 1.4 任一附件失效/不存在时不静默丢弃，直接失败；编辑补齐附件后可手动重试发出
    await assertFailedPreservedAndNoAutoRetry(async ({ backend, attachmentIds }) => {
      await backend.chat.removeAttachment({ attachmentId: attachmentIds[0]! })
      return {
        expectedCode: 'ATTACHMENT_NOT_FOUND',
        fixBeforeManualRetry: async () => {
          const newAtt = await backend.chat.selectAttachments({
            source: 'dialog',
            items: [{ kind: 'file', name: 'fixed.md', sizeBytes: 64, mimeType: 'text/markdown' }],
          })
          const validIds = newAtt.ok ? newAtt.data.added.map((a) => a.attachmentId) : []
          const stateSnap = await backend.firstRun.getState()
          const pid = (stateSnap.ok ? stateSnap.data.pendingSend?.pendingSendId : null) ?? ''
          await backend.firstRun.beginEditPendingSend({ pendingSendId: pid })
          backend.mockChat.setNextFailure('createConversation', {
            code: 'NETWORK_ERROR',
            customerMessage: '暂存编辑以便由手动重试验证派发',
            retryable: true,
          })
          const editedSnap = await backend.firstRun.commitEditPendingSend({
            pendingSendId: pid,
            text: '务必保留全部原文与选型',
            attachmentIds: validIds,
          })
          expect(editedSnap.ok && editedSnap.data.phase).toBe('dispatch-failed')
          backend.mockChat.setNextFailure('createConversation', null)
        },
      }
    })

    // 1.5 文件夹无效/不存在时不回退默认文件夹，直接失败；修改回有效文件夹后可手动重试发出
    {
      const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
      backend.mockFirstRun.configureCustomerProfile({
        customerKind: 'returning',
        explicitDefaultProviderId: 'claude',
        providerAvailabilityOverrides: { dsh: 'ready', claude: 'not-installed', codex: 'ready' },
      })
      await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
      const validFolderRes = await backend.chat.selectProjectFolder({ simulatedDisplayName: 'recovered-dir' })
      const validFolderId = validFolderRes.ok && validFolderRes.data.folder ? validFolderRes.data.folder.folderId : 'default-workspace'

      const queuedMissingFolder = await backend.firstRun.enqueuePendingSend({
        text: '指定目录绝不静默回退',
        folderId: 'folder-missing-999',
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        permissionMode: 'auto',
        interactionMode: 'plan',
        fastMode: true,
      })
      expect(queuedMissingFolder.ok).toBe(true)
      const pid = queuedMissingFolder.ok ? queuedMissingFolder.data.pendingSendId! : ''

      await backend.mockFirstRun.completeInstall()
      expect(backend.mockFirstRun.getDispatchCount()).toBe(0)
      expect(backend.mockFirstRun.getPendingSendPhase()).toBe('dispatch-failed')
      const sMissing = await backend.firstRun.getState()
      expect(sMissing.ok && sMissing.data.pendingSend?.failureCode).toBe('INVALID_INPUT')
      expect(sMissing.ok && sMissing.data.pendingSend?.draft?.folderId).toBe('folder-missing-999')
      await backend.mockFirstRun.completeInstall()
      expect(backend.mockFirstRun.getDispatchCount()).toBe(0)

      // 验证 failed 状态下也可撤回，或先编辑修复再手动 retryDispatchPendingSend
      await backend.firstRun.beginEditPendingSend({ pendingSendId: pid })
      backend.mockChat.setNextFailure('createConversation', {
        code: 'NETWORK_ERROR',
        customerMessage: '暂存目录修改',
        retryable: true,
      })
      await backend.firstRun.commitEditPendingSend({
        pendingSendId: pid,
        text: '指定目录绝不静默回退',
        folderId: validFolderId,
      })
      backend.mockChat.setNextFailure('createConversation', null)
      const retriedFolder = await backend.firstRun.retryDispatchPendingSend({ pendingSendId: pid })
      expect(retriedFolder.ok && retriedFolder.data.phase).toBe('dispatched')
      expect(backend.mockFirstRun.getDispatchCount()).toBe(1)
    }

    // 1.6 对照：sendMessage 已被对话受理，后续在对话运行阶段才报余额不足 -> 走对话自身 turn-failed，不退回 dispatch-failed
    {
      const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
      const chatEvents: ChatDomainEvent[] = []
      backend.chat.subscribe((ev) => chatEvents.push(ev))
      backend.mockFirstRun.configureCustomerProfile({
        customerKind: 'returning',
        explicitDefaultProviderId: 'claude',
        providerAvailabilityOverrides: { dsh: 'ready', claude: 'not-installed', codex: 'ready' },
      })
      await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
      const queued = await backend.firstRun.enqueuePendingSend({ text: '已受理后才额度不足' })
      expect(queued.ok).toBe(true)

      backend.mockChat.setNextTurnFailure({
        code: 'INSUFFICIENT_BALANCE',
        customerMessage: '对话执行期间账号余额不足，请充值后继续。',
        retryable: true,
        actionHint: 'topup',
      })

      await backend.mockFirstRun.completeInstall()
      expect(backend.mockFirstRun.getDispatchCount()).toBe(1)
      expect(backend.mockFirstRun.getPendingSendPhase()).toBe('dispatched')

      await backend.flushTurns()
      const failedEv = chatEvents.find((ev) => ev.type === 'turn-failed')
      expect(failedEv?.type === 'turn-failed' && failedEv.error.code).toBe('INSUFFICIENT_BALANCE')
      expect(backend.mockFirstRun.getPendingSendPhase()).toBe('dispatched')
    }
  })

  it('firstRun Item 2: remembers and strictly validates modelId, reasoningEffort, permissionMode, interactionMode & fastMode without falling back to defaults', async () => {
    // 2a. 记住 5 项选型并在编辑后原样用于建对话
    {
      const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
      backend.mockFirstRun.configureCustomerProfile({
        customerKind: 'returning',
        explicitDefaultProviderId: 'claude',
        providerAvailabilityOverrides: { dsh: 'ready', claude: 'not-installed', codex: 'ready' },
      })
      await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
      const q = await backend.firstRun.enqueuePendingSend({
        text: '保留全部选型',
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        permissionMode: 'auto',
        interactionMode: 'plan',
        fastMode: true,
      })
      expect(q.ok).toBe(true)
      const pid = q.ok ? q.data.pendingSendId! : ''
      await backend.firstRun.beginEditPendingSend({ pendingSendId: pid })
      const updated = await backend.firstRun.commitEditPendingSend({
        pendingSendId: pid,
        text: '修改后保留选型并改思考强度',
        reasoningEffort: 'medium',
      })
      expect(updated.ok && updated.data.draft?.modelId).toBe('claude-sonnet-4-6')
      expect(updated.ok && updated.data.draft?.reasoningEffort).toBe('medium')
      expect(updated.ok && updated.data.draft?.permissionMode).toBe('auto')
      expect(updated.ok && updated.data.draft?.interactionMode).toBe('plan')
      expect(updated.ok && updated.data.draft?.fastMode).toBe(true)

      await backend.mockFirstRun.completeInstall()
      expect(backend.mockFirstRun.getPendingSendPhase()).toBe('dispatched')
      const state = await backend.firstRun.getState()
      const convId = state.ok ? state.data.pendingSend?.dispatchedConversationId : null
      expect(Boolean(convId)).toBe(true)
      if (convId) {
        const conv = await backend.chat.getConversation({ conversationId: convId })
        expect(conv.ok && conv.data.modelId).toBe('claude-sonnet-4-6')
        expect(conv.ok && conv.data.reasoningEffort).toBe('medium')
        expect(conv.ok && conv.data.permissionMode).toBe('auto')
        expect(conv.ok && conv.data.interactionMode).toBe('plan')
        expect(conv.ok && conv.data.fastMode).toBe(true)
      }
    }

    // 2b. 权限档位为 null/undefined（例如缺失 ask 后未重新选择）或任一选型不可用 -> 停在 dispatch-failed，绝不静默回退默认值
    const strictRejectCases: Array<{
      label: string
      setupOverride?: (backend: ReturnType<typeof createMockUiBackend>) => void
      draftPatch: Record<string, unknown>
      expectedFailureCode: string
    }> = [
      {
        label: 'permissionMode is null',
        setupOverride: (backend) => {
          backend.setProviderPermissionSupportOverride('claude', {
            supported: true,
            modes: ['auto', 'full-access'],
            defaultMode: 'auto',
          })
          // 将默认档位先存成 accept-edits 再失效，使 getDefaults.permissionMode === null
        },
        draftPatch: { permissionMode: null },
        expectedFailureCode: 'PERMISSION_MODE_REQUIRED',
      },
      {
        label: 'unavailable modelId',
        draftPatch: { modelId: 'claude-retired-model-x' },
        expectedFailureCode: 'MODEL_UNAVAILABLE',
      },
      {
        label: 'unsupported reasoningEffort',
        draftPatch: { reasoningEffort: 'ultra-max-invalid' },
        expectedFailureCode: 'EFFORT_UNSUPPORTED',
      },
      {
        label: 'unsupported interactionMode',
        draftPatch: { modelId: 'claude-sonnet-4-6', reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'nonexistent-mode' },
        expectedFailureCode: 'INTERACTION_MODE_UNSUPPORTED',
      },
      {
        label: 'fastMode unsupported on haiku',
        draftPatch: { modelId: 'claude-haiku-4-5', reasoningEffort: null, permissionMode: 'auto', interactionMode: 'default', fastMode: true },
        expectedFailureCode: 'FAST_MODE_UNSUPPORTED',
      },
    ]

    for (const c of strictRejectCases) {
      const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
      backend.mockFirstRun.configureCustomerProfile({
        customerKind: 'returning',
        explicitDefaultProviderId: 'claude',
        providerAvailabilityOverrides: { dsh: 'ready', claude: 'not-installed', codex: 'ready' },
      })
      c.setupOverride?.(backend)
      await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
      const q = await backend.firstRun.enqueuePendingSend({
        text: `校验选项:${c.label}`,
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        permissionMode: 'auto',
        interactionMode: 'default',
        fastMode: false,
        ...(c.draftPatch as Record<string, never>),
      })
      expect(q.ok, c.label).toBe(true)
      await backend.mockFirstRun.completeInstall()
      expect(backend.mockFirstRun.getDispatchCount(), c.label).toBe(0)
      expect(backend.mockFirstRun.getPendingSendPhase(), c.label).toBe('dispatch-failed')
      const state = await backend.firstRun.getState()
      expect(state.ok && state.data.pendingSend?.failureCode, c.label).toBe(c.expectedFailureCode)
    }
  })

  it('firstRun Item 3 & Small 4: auto-withdraws pending send on tool switch/prepare, rejects non-installing enqueue, and keeps restartRequired across account switches', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
    const events: FirstRunDomainEvent[] = []
    backend.firstRun.subscribe((ev) => events.push(ev))

    backend.mockFirstRun.configureCustomerProfile({
      customerKind: 'returning',
      explicitDefaultProviderId: 'claude',
      providerAvailabilityOverrides: { dsh: 'ready', claude: 'not-installed', codex: 'not-installed' },
    })

    // 3a. 未点击安装（idle / waiting-elevation）时 enqueuePendingSend 拒收并返回「请先点击安装」
    const idleEnqueue = await backend.firstRun.enqueuePendingSend({ text: '还没点安装先发一句' })
    expect(!idleEnqueue.ok && idleEnqueue.error.code).toBe('TOOL_NOT_INSTALLING')
    expect(!idleEnqueue.ok && idleEnqueue.error.customerMessage).toContain('请先点击安装')

    backend.mockFirstRun.requireElevationBeforeInstall()
    const waitingElevationEnqueue = await backend.firstRun.enqueuePendingSend({ text: '等待管理员授权期间先发' })
    expect(!waitingElevationEnqueue.ok && waitingElevationEnqueue.error.code).toBe('TOOL_NOT_INSTALLING')
    expect(!waitingElevationEnqueue.ok && waitingElevationEnqueue.error.customerMessage).toContain('请先点击安装')

    // 3b. 开始安装 claude 后，传错目标工具（codex）也应被拒收
    await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
    const wrongProviderEnqueue = await backend.firstRun.enqueuePendingSend({
      providerId: 'codex',
      text: '传了另一个未在安装的工具',
    })
    expect(!wrongProviderEnqueue.ok && wrongProviderEnqueue.error.code).toBe('TOOL_NOT_INSTALLING')

    // 3c. 正确排队后，在等待安装期间切去已就绪的 dsh -> 自动撤回并保留 restoreToComposer + 原草稿，后续装好也不发出
    const q1 = await backend.firstRun.enqueuePendingSend({
      providerId: 'claude',
      text: '等待时切换工具自动撤回',
      skillIds: ['plan'],
      permissionMode: 'auto',
    })
    expect(q1.ok && q1.data.phase).toBe('queued-for-install')
    await backend.chat.setDefaultProvider({ providerId: 'dsh' })
    const afterSwitchState = await backend.firstRun.getState()
    expect(afterSwitchState.ok && afterSwitchState.data.pendingSend?.phase).toBe('withdrawn')
    expect(afterSwitchState.ok && afterSwitchState.data.pendingSend?.restoreToComposer).toBe(true)
    expect(afterSwitchState.ok && afterSwitchState.data.pendingSend?.draft?.text).toBe('等待时切换工具自动撤回')
    expect(afterSwitchState.ok && afterSwitchState.data.pendingSend?.draft?.skillIds).toEqual(['plan'])
    expect(
      events.some(
        (ev) => ev.type === 'pending-send-changed' && ev.pendingSend.phase === 'withdrawn' && ev.pendingSend.restoreToComposer,
      ),
    ).toBe(true)
    await backend.mockFirstRun.completeInstall()
    expect(backend.mockFirstRun.getDispatchCount()).toBe(0)

    // 3d. 在等待安装 claude 期间改去准备另一个工具（retryDefaultToolInstall({ providerId: 'codex' })）同样自动撤回原待发消息
    backend.mockFirstRun.configureCustomerProfile({
      customerKind: 'returning',
      explicitDefaultProviderId: 'claude',
      providerAvailabilityOverrides: { dsh: 'ready', claude: 'not-installed', codex: 'not-installed' },
    })
    await backend.firstRun.retryDefaultToolInstall({ elevationConfirmed: true })
    const q2 = await backend.firstRun.enqueuePendingSend({ text: '准备另一工具前排队的草稿' })
    expect(q2.ok && q2.data.phase).toBe('queued-for-install')
    const prepOther = await backend.firstRun.retryDefaultToolInstall({
      providerId: 'codex',
      elevationConfirmed: true,
    })
    expect(prepOther.ok && prepOther.data.providerId).toBe('codex')
    const afterPrepOther = await backend.firstRun.getState()
    expect(afterPrepOther.ok && afterPrepOther.data.pendingSend?.phase).toBe('withdrawn')
    expect(afterPrepOther.ok && afterPrepOther.data.pendingSend?.restoreToComposer).toBe(true)
    expect(afterPrepOther.ok && afterPrepOther.data.pendingSend?.draft?.text).toBe('准备另一工具前排队的草稿')

    // Small 4. restartRequired 是整机状态：A 触发需重启后，切到 B 再切回 A 都不能清掉
    backend.mockFirstRun.failInstall('unknown', { needsRestart: true })
    const restartA1 = await backend.firstRun.getState()
    expect(restartA1.ok && restartA1.data.installState.restartRequired).toBe(true)
    backend.switchAccount({ siteId: 'xm', userId: 10002, sessionRevision: 80 })
    const restartB = await backend.firstRun.getState()
    expect(restartB.ok && restartB.data.installState.restartRequired).toBe(true)
    backend.switchAccount({ siteId: 'xm', userId: 10001, sessionRevision: 81 })
    const restartA2 = await backend.firstRun.getState()
    expect(restartA2.ok && restartA2.data.installState.restartRequired).toBe(true)
  })
})
