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

    // 1. 双站与三平台能力矩阵（验证码登录默认关闭；改头像两站都不支持）
    const xmCaps = await xmBackend.account.getCapabilities()
    const apiCaps = await apiBackend.account.getCapabilities()
    const linuxCaps = await linuxBackend.account.getCapabilities()
    expect(xmCaps.ok && xmCaps.data.capabilities).toEqual({
      supportsPasswordLogin: true,
      supportsVerificationCodeLogin: false,
      supportsRegistration: true,
      requiresRegistrationEmailCode: true,
      supportsPasswordReset: true,
      supportsTwoFactorLogin: true,
      supportsSavedAccountSwitch: true,
      supportsDisplayNameUpdate: true,
      supportsAvatarUpdate: false,
      supportsChangePassword: true,
      supportsPersistentSession: true,
    })
    expect(apiCaps.ok && apiCaps.data.capabilities).toEqual({
      supportsPasswordLogin: true,
      supportsVerificationCodeLogin: false,
      supportsRegistration: false,
      requiresRegistrationEmailCode: false,
      supportsPasswordReset: false,
      supportsTwoFactorLogin: false,
      supportsSavedAccountSwitch: true,
      supportsDisplayNameUpdate: true,
      supportsAvatarUpdate: false,
      supportsChangePassword: true,
      supportsPersistentSession: true,
    })
    expect(linuxCaps.ok && linuxCaps.data.capabilities.supportsPersistentSession).toBe(false)

    // 2. 注册与邮箱验证码（xm 支持、api 不支持）
    const apiSendReg = await apiBackend.account.sendRegistrationCode({ email: 'new@example.com' })
    expect(!apiSendReg.ok && apiSendReg.error.code).toBe('REGISTRATION_DISABLED')
    const badReg = await xmBackend.account.register({
      username: 'new_user_1',
      email: 'new@example.com',
      registerPassword: 'RegPass999!',
    })
    expect(!badReg.ok && badReg.error.code).toBe('EMAIL_CODE_REQUIRED')
    const sendRegCode = await xmBackend.account.sendRegistrationCode({ email: 'new@example.com' })
    expect(sendRegCode.ok && sendRegCode.data.sent).toBe(true)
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
    expect(okReg.ok && okReg.data.registered).toBe(true)
    observedOutputs.push(okReg)

    // 3. 登录失败与两步验证流程（成功 + 错误码 + 过期 + api 不支持提交 2FA）
    const unauthLogout = await xmBackend.account.logout()
    expect(!unauthLogout.ok && unauthLogout.error.code).toBe('UNAUTHENTICATED')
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
    const okRemoveOther = await xmBackend.account.removeSavedAccount({ savedAccountId: 'saved-xm-twofa' })
    expect(okRemoveOther.ok && okRemoveOther.data.removed).toBe(true)

    // 5. 资料读取、改显示名、改头像（默认不支持 + 路径字符串拒收 + 能力打开后成功）
    const profileRes = await xmBackend.account.getProfile()
    expect(profileRes.ok && profileRes.data.avatarSupported).toBe(false)
    const badName = await xmBackend.account.updateDisplayName({ displayName: 'sk-123456' })
    expect(!badName.ok && badName.error.code).toBe('INVALID_INPUT')
    const goodName = await xmBackend.account.updateDisplayName({ displayName: '星芒老板' })
    expect(goodName.ok && goodName.data.displayName).toBe('星芒老板')
    const badAvatarPath = await xmBackend.account.updateAvatar({ assetRef: 'C:\\Users\\avatar.png' })
    expect(!badAvatarPath.ok && badAvatarPath.error.code).toBe('INVALID_INPUT')
    const unsupportedAvatar = await xmBackend.account.updateAvatar({ assetRef: 'preset-avatar-1' })
    expect(!unsupportedAvatar.ok && unsupportedAvatar.error.code).toBe('UNSUPPORTED')
    xmBackend.mockAccount.setCapabilitiesOverride({ supportsAvatarUpdate: true })
    const okAvatar = await xmBackend.account.updateAvatar({ assetRef: 'preset-avatar-1' })
    expect(okAvatar.ok && okAvatar.data.updated).toBe(true)
    xmBackend.mockAccount.setCapabilitiesOverride(null)
    observedOutputs.push(profileRes, goodName, okAvatar)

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
    expect(okReauth.ok && okReauth.data.authenticated).toBe(true)

    // 7. 修改密码：未确认回执同样强制清除本地会话；确认成功要求用新密码重登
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
    const okChange = await xmBackend.account.changePassword({
      currentPassword: 'Pass1234!',
      newPassword: 'NewPass999!',
    })
    expect(okChange.ok && okChange.data.requiresRelogin).toBe(true)
    expect(xmBackend.getLease()).toBeNull()
    const oldPassLogin = await xmBackend.account.login({ identifier: 'demo@example.com', loginPassword: 'Pass1234!' })
    expect(!oldPassLogin.ok && oldPassLogin.error.code).toBe('INVALID_CREDENTIALS')
    const newPassLogin = await xmBackend.account.login({ identifier: 'demo@example.com', loginPassword: 'NewPass999!' })
    expect(newPassLogin.ok && newPassLogin.data.status).toBe('authenticated')
    observedOutputs.push(unconfirmedChange, okChange, newPassLogin)

    // 8. 找回密码（xm 支持且返回值绝不携带明文新密码；api 不支持）
    const apiReset = await apiBackend.account.sendPasswordResetCode({ email: 'legacy@example.com' })
    expect(!apiReset.ok && apiReset.error.code).toBe('PASSWORD_RESET_UNSUPPORTED')
    const sendReset = await xmBackend.account.sendPasswordResetCode({ email: 'demo@example.com' })
    expect(sendReset.ok && sendReset.data.sent).toBe(true)
    const badReset = await xmBackend.account.resetPassword({ email: 'demo@example.com', verificationCode: '000000' })
    expect(!badReset.ok && badReset.error.code).toBe('EMAIL_CODE_INVALID')
    const eventIdxBeforeReset = xmEvents.length
    expect(xmBackend.getLease()?.userId).toBe(10001)
    const okReset = await xmBackend.account.resetPassword({ email: 'demo@example.com', verificationCode: '888666' })
    expect(okReset.ok && okReset.data.requiresRelogin).toBe(true)
    expect(xmBackend.getLease()).toBeNull()
    const resetSess = await xmBackend.account.getSession()
    expect(resetSess.ok && !resetSess.data.authenticated && resetSess.data.expiredNotice?.reason).toBe('passwordChanged')
    const resetEvents = xmEvents.slice(eventIdxBeforeReset)
    expect(resetEvents.some((ev) => ev.type === 'session-expired' && ev.notice.reason === 'passwordChanged')).toBe(true)
    expect(resetEvents.some((ev) => ev.type === 'session-changed' && !ev.session.authenticated)).toBe(true)
    expect(resetEvents.some((ev) => ev.type === 'saved-accounts-changed')).toBe(true)
    expect(resetEvents.some((ev) => ev.type === 'account-scope-reset' && ev.lease === null)).toBe(true)
    observedOutputs.push(okReset)

    // 9. 退出登录（saved-xm-10001 当前已通过 resetPassword 标记过期，先清除 saved-xm-10002 过期标志后再切换或重登退出）
    xmBackend.mockAccount.setSavedAccountExpired('saved-xm-10002', false)
    const loggedInOther = await xmBackend.account.switchSavedAccount({ savedAccountId: 'saved-xm-10002' })
    expect(loggedInOther.ok).toBe(true)
    const logoutRes = await xmBackend.account.logout()
    expect(logoutRes.ok && logoutRes.data.loggedOut).toBe(true)
    expect(xmBackend.getLease()).toBeNull()

    // 10. I3 红线核查：全量返回体与事件绝对不含明文口令或验证码
    const serialized = JSON.stringify({ observedOutputs, xmEvents })
    for (const secretInput of ['Pass1234!', 'NewPass999!', 'TempUnconfirmed1!', 'RegPass999!', 'WrongPassword!', '123456', '654321', '888666']) {
      expect(serialized.includes(secretInput)).toBe(false)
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

    // 3. 整机一次性旧版升级提示：A 关掉后切 B 再切回 A 均不复现
    const stateA1 = await backend.firstRun.getState()
    expect(stateA1.ok && stateA1.data.upgradeNotice.visible).toBe(true)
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

    await backend.chat.sendMessage({ conversationId: claudeFastConv.data.conversationId, text: '执行任务' })
    const busyCompact = await backend.chat.compactContext({ conversationId: claudeFastConv.data.conversationId })
    expect(!busyCompact.ok && busyCompact.error.code).toBe('TURN_ALREADY_RUNNING')
    await backend.flushTurns()

    // 3. 语音输入 5 态完整流转与错误码
    expect([...CHAT_VOICE_INPUT_STATES]).toEqual([
      'not-downloaded',
      'downloading',
      'no-microphone-permission',
      'ready',
      'listening',
    ])
    const vInit = await backend.chat.getVoiceInputState()
    expect(vInit.ok && vInit.data.state).toBe('not-downloaded')
    const startWithoutModel = await backend.chat.startVoiceInput()
    expect(!startWithoutModel.ok && startWithoutModel.error.code).toBe('VOICE_MODEL_NOT_DOWNLOADED')

    backend.mockChat.setVoiceInputState('downloading', { downloadProgressPercent: 40 })
    const dlWhileDownloading = await backend.chat.downloadVoiceModel()
    expect(!dlWhileDownloading.ok && dlWhileDownloading.error.code).toBe('VOICE_MODEL_DOWNLOADING')

    backend.mockChat.setVoiceInputState('no-microphone-permission')
    const startNoMic = await backend.chat.startVoiceInput()
    expect(!startNoMic.ok && startNoMic.error.code).toBe('MICROPHONE_PERMISSION_DENIED')

    backend.mockChat.setVoiceInputState('not-downloaded')
    const dlOk = await backend.chat.downloadVoiceModel()
    expect(dlOk.ok && dlOk.data.snapshot.state).toBe('ready')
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
    ): Promise<T> => {
      let releaseGate!: () => void
      let entered!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
      backend.setAsyncGate(async () => {
        entered()
        await gatePromise
      })
      const pending = startOp()
      await enteredPromise
      backend.setAsyncGate(null)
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

    // 4. changePassword 打断 account.updateDisplayName
    await backend.account.login({ identifier: 'demo@example.com', loginPassword: 'Pass1234!' })
    const r4 = await runWithSwitchTrigger(
      () => backend.account.updateDisplayName({ displayName: '并发改名' }),
      () => backend.account.changePassword({ currentPassword: 'Pass1234!', newPassword: 'ConcurrentNew1!' }),
    )
    expect(!r4.ok && r4.error?.code).toBe('ACCOUNT_SWITCHED')
  })
})
