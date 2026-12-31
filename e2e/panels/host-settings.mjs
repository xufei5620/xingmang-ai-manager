import assert from 'node:assert/strict'
import { hurryNotices } from './notices.mjs'

// 设置里跟账号、这台电脑有关的几页接上真数据以后的样子。用的是假接口：不联网，不动真设置。

/** 在页面里跑。只有正式入口认 window.xingmangUi，预览页不受影响。 */
function installFakeBridge() {
  if (!window.location.pathname.includes('/panels/host/')) return
  const setup = JSON.parse(window.name || '{}')
  const ok = (data) => ({ ok: true, data })
  const fail = (code, customerMessage) => ({ ok: false, error: { code, customerMessage, retryable: false } })
  const calls = []
  const listeners = { access: new Set(), account: new Set(), avatars: new Set(), chat: new Set(), closeWindow: new Set(), deviceData: new Set(), messages: new Set(), settings: new Set(), storage: new Set(), updates: new Set(), window: new Set() }
  const listen = (name) => (listener) => { listeners[name].add(listener); return () => listeners[name].delete(listener) }
  const emit = (name, event) => { for (const listener of [...listeners[name]]) listener(event) }
  const quiet = () => () => undefined
  let savedAccounts = [
    { savedAccountId: 's7', username: 'demo', displayName: '示例', isCurrent: true, sessionExpired: false },
    { savedAccountId: 's8', username: 'lin', displayName: '小林', isCurrent: false, sessionExpired: false },
    { savedAccountId: 's9', username: 'old', displayName: null, isCurrent: false, sessionExpired: true },
  ]
  /** `setup.held` 里写的那个调用先不回话，等用例说放行。 */
  let release = () => undefined
  let heldSettings
  function holdSettings() {
    heldSettings = new Promise((resolve) => { release = resolve })
  }
  // 只快进这一页的读取期限。等重试成功后再放行旧请求，确认它不能盖掉新的内容。
  if (setup.stalledRead) {
    const schedule = window.setTimeout.bind(window)
    window.setTimeout = (callback, ms, ...args) => schedule(callback, ms === 15_000 ? 100 : ms, ...args)
  }
  const read = (name, result) => {
    if (setup.stalledRead !== name) return result
    return new Promise((resolve) => { release = () => resolve(fail('UNAVAILABLE', '旧的读取失败')) })
  }
  const record = (name, act) => async (...args) => {
    calls.push([name, ...args])
    if (setup.held === name) await new Promise((resolve) => { release = resolve })
    return act(...args)
  }
  const capabilities = { accountKind: 'xingmang', supportsPasswordLogin: true, supportsPasswordReset: true, supportsDisplayNameUpdate: true, supportsChangePassword: true, supportsRememberLogin: true, supportsLoginDevices: true, supportsSavedAccountSwitch: true, passwordMinLength: 8, passwordMaxLength: 20, ...setup.capabilities }
  let displayName = '示例'
  let remembered = true
  let devices = [
    { deviceSessionId: 'here', current: true, userAgent: 'xingmang-ai-manager/1.0.0 (Windows NT 10.0)', lastActiveAt: new Date().toISOString() },
    { deviceSessionId: 'other', current: false, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36', lastActiveAt: new Date().toISOString() },
  ]
  let pendingNewPasswordSetup = setup.pendingNewPasswordSetup ?? false
  // 跟主程序一样：等着验证码的时候退出才有话说，平常从登录页回来不弹这一句。
  let waitingForCode = false
  let offline = setup.offline ?? false
  const restoring = () => ({ authenticated: false, sessionRevision: 0, account: null, restoring: { userId: 7, retrying: true, customerMessage: '暂时连不上账号服务' }, pendingTwoFactor: null, expiredNotice: null, capabilities })
  let signedOut = setup.signedOut ?? false
  let requested = null
  function requestConversation(conversationId) {
    requested = { kind: 'conversation', conversationId }
    emit('messages', { type: 'open-requested', sessionRevision: 1 })
  }
  const session = () => signedOut ? { ...restoring(), restoring: null } : offline ? restoring() : ({ authenticated: true, sessionRevision: 1, pendingNewPasswordSetup, account: { userId: 7, username: 'demo', displayName, group: null }, capabilities })
  const profile = () => ({ userId: 7, username: 'demo', displayName, email: 'demo@example.com', group: null, updatedAt: new Date().toISOString() })
  let avatar = { kind: 'initial' }
  let snapshot = {
    partialNotifications: setup.partialNotifications ?? [],
    claudeWriteBoundary: setup.claudeWriteBoundary,
    problemReportingNoticeShown: setup.problemReportingNoticeShown,
    settings: {
      theme: 'system', highContrast: false, scale: '100', largeText: false, reduceMotion: false, hardwareAcceleration: true,
      launchAtLogin: false, closeBehavior: 'ask', checkEnvironmentOnStart: true, desktopNotifications: true, notifyTaskAttention: true, notifyTaskInterrupted: true, notifyLowBalance: true, notifyHighSpend: true, notifyInstallResults: true, notifyAnnouncements: true,
      route: 'auto', remindRestart: true, downloadSource: 'auto', claudeWritesInsideProject: false, omitAiSignature: false, autoUpdateTools: false, sendErrorReports: true, shareUsageStatistics: true, checkUpdatesOnStart: true, downloadUpdatesAutomatically: true,
      ...setup.deviceSettings,
      ...setup.privacy,
    },
    unavailable: setup.unavailable ?? [], pendingRestart: [], launchAtLoginNote: null, workFolderName: null, instructions: setup.instructions ?? '',
  }
  const setSnapshot = (next) => { snapshot = next; emit('settings', { type: 'settings-changed', snapshot }) }
  let update = { state: { status: 'current' }, currentVersion: '1.0.0', releases: [{ version: '1.0.0', changes: ['首个版本'] }], required: false, needsSystemInstaller: false, installNote: '重启后可能弹出系统密码框' }
  const setUpdate = (state, change = {}) => { update = { ...update, ...change, state }; emit('updates', { type: 'update-changed', snapshot: update }) }
  const entry = (entryId, name, status = 'enabled') => ({ entryId, name, tail: `7f2${entryId}`, usedAmount: 3.2, remainingAmount: null, unlimited: true, status, expiresAt: null })
  let expandedGroups = setup.expandedGroups
  let entries = setup.accessEntries ?? (setup.exhaustedKey
    ? [{ ...entry('1', 'Codex（自动创建）', 'exhausted'), remainingAmount: 0, unlimited: false }]
    : [entry('1', '编辑器'), entry('2', '旧电脑', 'disabled')])
  let accessRevision = 1
  let holdNextAccessList = false
  const holdAccessRefresh = () => {
    holdNextAccessList = true
    emit('access', { type: 'access-changed', sessionRevision: accessRevision })
  }
  const setEntries = (next, revision = accessRevision) => {
    entries = next
    accessRevision = revision
    emit('access', { type: 'access-changed', sessionRevision: accessRevision })
  }
  let backups = [{ backupId: 'b1', providerId: 'codex', reason: 'before-change', createdAt: '2025-12-19T01:20:00.000Z', owner: 'other', ownerName: 'lin' }]
  let reclaimable = 1181116006
  const conversation = (change) => ({ conversationId: 'c1', providerId: 'codex', title: '周报', projectLabel: null, runState: 'running', activeTurnId: 't1', hasPendingRequest: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...change })
  const keychainRefused = { ok: false, error: { code: 'SERVER_ERROR', retryable: false, actionHint: 'restart-app', customerMessage: 'Mac 钥匙串未授权，星芒无法读取本机登录信息，已保存的账号不受影响。请点击「重新打开星芒」，在钥匙串弹窗中输入本机开机密码并点击「始终允许」。如持续提示密码错误，请尝试以前使用的开机密码。' } }
  let folder = { sessionRevision: 1, state: 'ready', displayLocation: 'C 盘 · 个人文件夹 · 星芒AI素材', createdByDefault: false, earlierFolder: null, progress: null, lastMove: null, waitingWorks: 0, needsReviewWorks: 1, ...setup.folder }
  let olderBytes = 97 * 1024 ** 2
  const setFolder = (change) => { folder = { ...folder, ...change }; emit('storage', { type: 'storage-changed', sessionRevision: 1, snapshot: folder }) }
  window.xingmangUi = {
    recovery: {
      returnToClassic: record('returnToClassic', async () => setup.switchFailed
        ? fail('UNAVAILABLE', '未能切换')
        : ok({ restarting: !setup.switchCancelled })),
    },
    account: {
      getSession: async () => ok({ ...session(), runningWork: setup.runningWork }),
      getProfile: async () => setup.profileFails ? fail('NETWORK_ERROR', '网络连接失败，请稍后重试。') : read('profile', ok(profile())),
      getRememberedLogin: async () => {
        if (setup.rememberedReadFails) return fail('SERVER_ERROR', '暂时读不到')
        if (!remembered) return record('readAfterClear', () => ok({ identifier: null, hasStoredCredential: false }))()
        return ok({ identifier: 'demo', hasStoredCredential: true })
      },
      clearRememberedLogin: record('clearRemembered', async () => {
        if (setup.clearFails) return fail('SERVER_ERROR', '密码未能清除，请重试')
        remembered = false
        return ok({ cleared: true })
      }),
      updateDisplayName: record('rename', async (input) => { displayName = input.displayName; return ok(profile()) }),
      sendPasswordResetCode: record('sendResetMail', async () => ok({ sent: true, cooldownSeconds: 60, customerMessage: '' })),
      resetPassword: record('resetPassword', async () => { waitingForCode = true; return ok({ status: 'needs-two-factor', expiresAt: new Date(Date.now() + 300000).toISOString(), customerMessage: '请输入验证器中的最新验证码。' }) }),
      submitTwoFactorCode: record('submitCode', async ({ twoFactorCode }) => {
        if (twoFactorCode !== '123456') return fail('TWO_FACTOR_INVALID_CODE', '验证码不正确')
        waitingForCode = false
        if (!setup.newPasswordRefused) return ok(session())
        pendingNewPasswordSetup = true
        return fail('SERVER_ERROR', '已登录，但新密码没有设置成功。')
      }),
      cancelTwoFactorLogin: record('cancelCode', async () => {
        const left = waitingForCode
        waitingForCode = false
        return ok({ cancelled: true, ...(left && { customerMessage: '原密码已失效，新密码还没有设置成功。' }) })
      }),
      copyResetTemporaryPassword: record('copyTemporary', async () => ok({ copied: true })),
      changePassword: record('changePassword', async ({ currentPassword, useResetTemporaryCredential }) => useResetTemporaryCredential || currentPassword === 'old-password' ? ok({ changed: true, requiresRelogin: false, sessionRevision: 1, customerMessage: '密码已修改。' }) : fail('INVALID_CREDENTIALS', '当前密码不正确。')),
      listSavedAccounts: async () => {
        if (setup.accountsFail) return fail('UNAVAILABLE', '已保存的账号暂时打不开')
        return setup.keychainRefused && signedOut ? keychainRefused : ok(savedAccounts)
      },
      removeSavedAccount: record('removeAccount', async ({ savedAccountId }) => {
        savedAccounts = savedAccounts.filter((entry) => entry.savedAccountId !== savedAccountId)
        return ok({ removed: true })
      }),
      switchSavedAccount: record('switchAccount', async () => setup.keychainRefused ? keychainRefused : ok({ switched: true })),
      login: record('login', async () => {
        if (setup.loginProblem) return { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '登录失败', problemCode: 'P05-app-net', retryable: true } }
        if (setup.keychainRefused) return keychainRefused
        if (setup.requireTwoFactor) return ok({ status: 'two-factor-required', expiresAt: '', customerMessage: '' })
        if (!signedOut) { waitingForCode = true; return ok({ status: 'needs-two-factor' }) }
        signedOut = false
        emit('account', { type: 'session-changed', sessionRevision: 1, session: session() })
        return ok({ status: 'authenticated', session: session() })
      }),
      listLoginDevices: record('listLoginDevices', () => ok(devices)),
      revokeLoginDevice: record('revoke', async ({ deviceSessionId }) => { devices = devices.filter((device) => device.deviceSessionId !== deviceSessionId); return ok({ revokedDeviceSessionId: deviceSessionId, current: false, sessionRevision: 1 }) }),
      logout: record('logout', async () => {
        emit('account', { type: 'session-changed', sessionRevision: 2, session: { ...session(), authenticated: false, account: null, sessionRevision: 2 } })
        return ok({ loggedOut: true, sessionRevision: 2 })
      }),
      subscribe: listen('account'),
    },
    chat: {
      listProviders: async () => fail('UNSUPPORTED', '没有'),
      getToolColumnPreferences: async () => fail('UNSUPPORTED', '没有'),
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: setup.drafts ?? [] }),
      saveDraft: async () => ok({ kept: true }),
      listProjects: async () => ok({ items: [], nextCursor: null, hasMore: false }),
      getConversationStatus: async () => ok({ items: [], tools: [] }),
      listConversations: async () => ok({ items: setup.answering ? [conversation()] : setup.answered ? [conversation({ runState: 'idle', activeTurnId: null })] : [], nextCursor: null }),
      getConversation: record('getConversation', async ({ conversationId }) => {
        const { createFakeConversation, createFakeMessage } = await import('/xingmang/panels/host/fake-bridge.ts')
        return ok(createFakeConversation(conversationId, { messages: [createFakeMessage('answer', 'turn', 'assistant', '通知里的回复')] }))
      }),
      removeConversation: record('removeConversation', async ({ conversationId }) => ok({ conversationId, removed: true })),
      subscribe: listen('chat') },
    window: { openLink: record('openLink', async () => ok({ opened: true })), getState: async () => ok({ platform: setup.platform ?? 'windows', maximized: false, theme: setup.theme ?? 'light' }), retrySignIn: record('retrySignIn', async () => {
      if (setup.signInLost) {
        offline = false
        signedOut = true
        emit('account', { type: 'session-changed', sessionRevision: 1, session: session() })
        await new Promise((resolve) => setTimeout(resolve, 60))
        return ok({ signedIn: false })
      }
      if (!setup.networkBack) return ok({ signedIn: false })
      offline = false
      emit('account', { type: 'session-changed', sessionRevision: 1, session: session() })
      return ok({ signedIn: true })
    }), restartApp: record('restartApp', async () => ok({ restarting: true })), reportReady: async () => ok({ recorded: true }), subscribe: listen('window') },
    // 没有账号那一栏时，设置一打开先停在订单上。
    billing: {
      getBalance: async () => setup.balance === undefined ? fail('NETWORK_ERROR', '没有') : ok({ displayAmount: setup.balance }),
      getCapabilities: async () => fail('NETWORK_ERROR', '没有'), subscribe: quiet,
      topup: { listTopupOrders: async () => fail('NETWORK_ERROR', '没有') },
    },
    domains: {
      list: async () => ok({ ready: setup.domains ?? ['access', 'avatars', 'closeWindow', 'deviceData', 'settings', 'updates'], failed: setup.failedDomains ?? [] }),
      forSession: () => ({
        diagnostics: {
          getCheckState: async () => ok({ revision: 0, run: { status: 'idle' }, issues: [], fixed: [], optional: [], healthy: [] }),
          getSupportContact: async () => ok({ accountLines: [] }),
          getServiceStatus: async () => ok({ maintenance: false, checkedAt: new Date().toISOString() }),
          listLogs: record('listLogs', async () => setup.logsFail
            ? fail('UNAVAILABLE', '暂时无法读取运行日志')
            : ok([{ id: 'entry-1', at: new Date().toISOString(), level: 'info', sourceId: 'tools', message: '工具检查已完成', detail: '检查结果正常' }])),
          copyLog: record('copyLog', async () => ok({ copied: true })),
          exportLogs: record('exportLogs', async () => ok({ exportId: 'logs-1', folderLabel: '下载', count: 1 })),
          openLogFolder: record('openLogFolder', async () => ok({ opened: true })),
          subscribe: quiet,
        },
        deviceData: {
          ...(setup.transfer && {
            exportTransfer: record('exportTransfer', async ({ settings, conversations }) => ok({ settings, conversations: conversations ? 2 : 0 })),
            chooseTransfer: record('chooseTransfer', async () => ok(setup.transfer.files?.shift() ?? null)),
            cancelTransfer: record('cancelTransfer', async () => ok({ canceled: true })),
            importTransfer: record('importTransfer', async ({ replaceSettings }) => {
              if (setup.transfer.expired) {
                setup.transfer.expired = false
                return fail('TRANSFER_FAILED', '预览已过期，请重新选择文件。')
              }
              if (replaceSettings) setSnapshot({ ...snapshot, settings: { ...snapshot.settings, largeText: true } })
              if (setup.transfer.settingsOnly) return ok({ added: 0, existing: 0, settings: 1 })
              return ok({ added: 1, existing: 1, settings: replaceSettings ? 1 : 0 })
            }),
            listTransferred: record('listTransferred', async () => ok({ items: [{ id: 'copy-a', title: '昨天的笔记' }] })),
            readTransferred: record('readTransferred', async () => ok({
              title: '昨天的笔记',
              messages: [{ role: 'user', content: '查看笔记' }, { role: 'assistant', content: '<a>只读文字</a>\n第二行' }],
            })),
          }),
          getStorageUsage: record('getStorageUsage', async () => {
            if (setup.usageFails) return fail('UNAVAILABLE', '暂时无法计算占用空间')
            if (reclaimable === 0 && setup.stalledRead === 'usageAfterClean') await new Promise((resolve) => { release = resolve })
            return ok({ parts: [{ part: 'works', bytes: 1717986918 }, { part: 'conversations', bytes: 536870912 }, { part: 'reclaimable', bytes: reclaimable }] })
          }),
          cleanUp: record('cleanUp', async () => {
            const freedBytes = reclaimable
            reclaimable = 0
            if (setup.usageFailsAfterClean) setup.usageFails = true
            return ok({ freedBytes })
          }),
          listBackups: record('listBackups', async () => setup.backupsFail ? fail('UNAVAILABLE', '暂时无法读取备份，请稍后重试') : ok({ backups, limit: 200 })),
          createBackup: record('createBackup', async () => { backups = [{ backupId: 'b2', providerId: 'claude', reason: 'manual', createdAt: new Date().toISOString(), owner: 'current', ownerName: null }, ...backups]; emit('deviceData', { type: 'backups-changed' }); return ok({ created: 1 }) }),
          restoreBackup: record('restoreBackup', async () => ok({ providerId: 'codex' })),
          openLogs: record('openLogs', async () => ok({ opened: true })),
          readLicenses: record('readLicenses', async () => ok({ text: '许可清单' })),
          subscribe: listen('deviceData'),
        },
        access: {
          list: record('listAccess', async () => {
            const result = ok({
              entries, sessionRevision: accessRevision, incomplete: setup.incomplete ?? false, canEnable: true, canDisable: setup.canDisable ?? false,
              expandedGroups, quotaRules: setup.quotaRules ?? { unit: 500000, historical: false },
            })
            if (setup.offlineAfterDisable && !setup.networkBack && calls.some(([name]) => name === 'disableAccess')) return fail('UNAVAILABLE', '暂时无法读取列表')
            if (holdNextAccessList) {
              holdNextAccessList = false
              await new Promise((resolve) => { release = resolve })
            }
            return result
          }),
          saveGroups: record('saveGroups', async (groups) => { expandedGroups = groups; return ok({ saved: true }) }),
          disable: record('disableAccess', async ({ entryId, sessionRevision }) => {
            if (sessionRevision === accessRevision) setEntries(entries.map((item) => item.entryId === entryId ? { ...item, status: 'disabled' } : item))
            return ok({ disabled: true })
          }),
          changeQuota: record('changeQuota', async ({ entryId, remainingAmount, unlimited }) => {
            setEntries(entries.map((item) => item.entryId === entryId ? { ...item, remainingAmount, unlimited, status: setup.exhaustedKey ? 'disabled' : item.status } : item))
            return ok({ outcome: setup.exhaustedKey ? 'needs-enable' : 'saved' })
          }),
          listModelScopes: record('listModelScopes', async () => {
            if (setup.scopesOffline) {
              setup.scopesOffline = false
              return fail('UNAVAILABLE', '网络已断开，请检查网络连接。')
            }
            return ok(setup.scopes ?? [{ scopeId: 'default', label: '全部模型' }, { scopeId: 'media', label: '图片' }])
          }),
          create: record('createAccess', async ({ name }) => {
            if (setup.createFailsOnce) {
              setup.createFailsOnce = false
              return fail('REFUSED', '请换个名称再试')
            }
            const created = entry('9', name)
            setEntries([created, ...entries])
            return ok({ entry: created })
          }),
          enable: record('enableAccess', async ({ entryId }) => { setEntries(entries.map((item) => item.entryId === entryId ? { ...item, status: 'enabled' } : item)); return ok({ enabled: true }) }),
          remove: record('removeAccess', async ({ entryId }) => {
            if (setup.removeFails) return fail('REFUSED', '未能保存该密钥的额度设置，暂未删除。请稍后重试。')
            setEntries(entries.filter((item) => item.entryId !== entryId))
            return ok({ removed: true })
          }),
          copyContent: record('copyAccess', async () => ok({ copied: true })),
          copyAddress: record('copyAddress', async () => ok({ copied: true })),
          test: record('testAccess', async () => ok({ modelCount: 3, durationMs: 412 })),
          subscribe: listen('access'),
        },
        avatars: {
          getAvatar: async () => ok(avatar),
          setAvatar: record('setAvatar', async (next) => { if (setup.avatarFails) { setup.avatarFails = false; return fail('UNAVAILABLE', '头像未能保存') } avatar = next; emit('avatars', { type: 'avatar-changed', sessionRevision: 1, avatar }); return ok(avatar) }),
          subscribe: listen('avatars'),
        },
        messages: {
          getSnapshot: async () => ok({ categories: [], items: [], unreadCount: 0 }),
          takeRequested: record('takeRequested', async () => {
            const target = requested
            requested = null
            return ok({ target })
          }),
          subscribe: listen('messages'),
        },
        automations: {
          getOverview: record('readAutomations', async () => fail(offline ? 'UNAUTHENTICATED' : 'UNAVAILABLE', offline ? '请先登录。' : '自动任务读取失败')),
          subscribe: quiet,
        },
        closeWindow: {
          reportUnsaved: record('reportUnsaved', async () => ok({ noted: true })),
          confirmShown: record('confirmShown', async () => ok({ shown: true })),
          answer: record('answerClose', async () => ok({ accepted: true })),
          subscribe: listen('closeWindow'),
        },
        settings: {
          getSettings: async () => {
            if (setup.transfer) calls.push(['getSettings'])
            if (heldSettings) await heldSettings
            if (setup.holdNextRouteRead) {
              setup.holdNextRouteRead = false
              const before = snapshot
              calls.push(['heldRouteRead'])
              await new Promise((resolve) => { release = resolve })
              return ok(before)
            }
            return read('settings', ok(snapshot))
          },
          updateSettings: record('updateSettings', async (input) => {
            await new Promise((resolve) => setTimeout(resolve, 60))
            if (setup.failFirstRoute && input.route === 'route-1') {
              setup.holdNextRouteRead = true
              return fail('SAVE_FAILED', '线路没有保存成功，请重试')
            }
            if (setup.saveFails) return fail('SAVE_FAILED', setup.saveFailureMessage ?? '设置未能保存，请稍后重试。')
            if (input.problemReportingNoticeShown === true) {
              setSnapshot({ ...snapshot, problemReportingNoticeShown: true })
              return ok(snapshot)
            }
            const { resetTextSize, ...changes } = input
            const settings = { ...snapshot.settings, ...changes }
            if (resetTextSize) Object.assign(settings, { scale: '100', largeText: setup.largeTextByDefault === true })
            setSnapshot({
              ...snapshot, settings,
              ...(input.claudeWritesInsideProject !== undefined && setup.writeBoundaryAfterSave
                ? { claudeWriteBoundary: setup.writeBoundaryAfterSave } : {}),
              partialNotifications: snapshot.partialNotifications.filter((key) => !(key in input)),
              pendingRestart: settings.hardwareAcceleration ? [] : ['hardwareAcceleration'],
            })
            if ((setup.delayReportReply && 'sendErrorReports' in input) || (setup.delayRouteReply && input.route === 'route-1')) {
              const saved = snapshot
              await new Promise((resolve) => { release = resolve })
              return ok(saved)
            }
            return ok(snapshot)
          }),
          saveInstructions: record('saveInstructions', async ({ text }) => {
            setSnapshot({ ...snapshot, instructions: text })
            if (!setup.partialInstructions) return ok(snapshot)
            setup.partialInstructions = false
            return fail('PARTLY_APPLIED', '已保存，但未能写入 Codex，请检查后重试')
          }),
          chooseWorkFolder: record('chooseFolder', async () => { setSnapshot({ ...snapshot, workFolderName: '示例项目' }); return ok({ status: 'chosen', snapshot }) }),
          subscribe: listen('settings'),
        },
        storage: {
          getState: async () => {
            if (!setup.folderReadFails || setup.networkBack) return ok(folder)
            return fail('UNAVAILABLE', '暂时读不到素材目录')
          },
          listPlaces: async () => ok([
            { placeId: 'place-d', displayLocation: 'D 盘 · 星芒AI素材', availableBytes: 412 * 1024 ** 3, onSystemDisk: false, syncedBy: null },
            { placeId: 'place-c', displayLocation: 'C 盘 · 个人文件夹 · 星芒AI素材', availableBytes: 38 * 1024 ** 3, onSystemDisk: true, syncedBy: null, current: folder.state === 'ready' },
          ]),
          browseForExistingFolder: record('findStorage', async () => ok(null)),
          chooseFolder: record('chooseStorage', async () => { setFolder({ state: 'moving', progress: { files: 3, totalFiles: 12, bytes: 25, totalBytes: 100 } }); return ok(folder) }),
          measureOlderCopies: async () => ok({ bytes: olderBytes }),
          removeOlderCopies: async () => {
            const freedBytes = olderBytes
            olderBytes = 0
            return ok({ freedBytes })
          },
          subscribe: listen('storage'),
        },
        updates: {
          getState: async () => ok(update),
          removeCliHooks: record('removeCliHooks', async () => {
            if (!setup.cleanupFailsOnce) return ok({ removed: true })
            setup.cleanupFailsOnce = false
            return fail('FAILED', 'Claude Code 的设置未能处理。')
          }),
          check: record('check', async () => { setUpdate({ status: 'available', version: '1.0.1' }); return ok({ started: true }) }),
          download: record('download', async () => { setUpdate({ status: 'downloading', version: '1.0.1', percent: 25, transferredBytes: 26214400, totalBytes: 104857600, bytesPerSecond: 2097152 }); return ok({ started: true }) }),
          install: record('install', async () => ok({ started: true })),
          openDownloadPage: record('openDownloadPage', async () => setup.downloadPageFails ? fail('FAILED', '下载页未能打开，请重试') : ok({ opened: true })),
          subscribe: listen('updates'),
        },
        bots: { subscribe: quiet, getOverview: async () => ok((await import('/xingmang/panels/fixtures/bots.ts')).emptyOverview) },
      }),
    },
  }
  function reconnect() {
    setup.stalledRead = undefined
    setup.profileFails = false
    setup.usageFails = false
    setup.backupsFail = false
    setup.logsFail = false
    setup.accountsFail = false
  }
  // `waitForFunction` 不等 async 判断的结果，要等一项写进去就同步看这一份。
  window.fakeHost = { release: () => release(), settings: () => snapshot.settings, capabilities, emit, calls, conversation, requestConversation, setFolder, setUpdate, setEntries, holdAccessRefresh, holdSettings, networkBack: () => { setup.networkBack = true }, reconnect }
}

export default function register({ check, open, visit }) {
  let installed = false

  async function openHost(page, setup = {}) {
    if (!installed) {
      await page.addInitScript(installFakeBridge)
      installed = true
    }
    await open('首页5_消息')
    const url = '/xingmang/panels/host/index.html' + (setup.trial ? '?classic=1' : '')
    await visit(page, url, setup.signedOut ? '.login-form' : '.composer', () => page.evaluate((value) => { window.name = value }, JSON.stringify(setup)))
  }
  async function openSettings(page, setup = {}, section) {
    await openHost(page, setup)
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '设置' }).click()
    await settings(page).waitFor()
    if (section) await settings(page).getByRole('button', { name: section, exact: true }).click()
  }
  const openAccountMenu = (page) => page.getByRole('button', { name: '示例', exact: false }).first().click()
  const settings = (page) => page.getByRole('dialog', { name: '设置' })
  /** 确认按钮画出来半秒以后才收。在页面里数，机器慢、画得晚也一样准。 */
  const readTheQuestion = (page) => page.evaluate(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600))) }))
  const called = (page, name) => page.evaluate((wanted) => window.fakeHost.calls.filter(([other]) => other === wanted).map(([, ...args]) => args), name)

  check('a failed draft write protects sign-out and account switching and clears after saving', async (page) => {
    await openHost(page, { runningWork: [] })
    await page.evaluate(() => {
      window.xingmangUi.chat.saveDraft = async () => ({ ok: true, data: { kept: false, problem: 'no-room' } })
    })
    const input = page.locator('.composer textarea').first()
    await input.fill('刚刚编辑的内容')
    await page.getByText(/没发出去的文字太多/).waitFor()
    assert.deepEqual((await called(page, 'reportUnsaved')).at(-1), [{ boardCount: 0, chatDraft: 'text' }])
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    const logout = page.getByRole('dialog', { name: '退出登录' })
    await logout.getByText(/对话草稿/).waitFor()
    await logout.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await called(page, 'logout'), [])
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /小林/ }).click()
    const ask = page.getByRole('alertdialog', { name: '切换账号' })
    await ask.getByText(/对话草稿/).waitFor()
    await ask.getByRole('button', { name: '取消' }).click()
    await page.keyboard.press('Escape')
    assert.equal(await input.inputValue(), '刚刚编辑的内容')
    await page.evaluate(() => {
      window.xingmangUi.chat.saveDraft = async () => ({ ok: true, data: { kept: true } })
    })
    await input.fill('写好以后存下')
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'reportUnsaved').at(-1)?.[1]?.chatDraft === undefined)
    assert.deepEqual((await called(page, 'reportUnsaved')).at(-1), [{ boardCount: 0 }])
  })

  check('renewing a session does not discard the profile form or submit it', async (page) => {
    await openSettings(page)
    await settings(page).getByRole('button', { name: '修改密码' }).click()
    const form = page.getByRole('dialog', { name: '修改密码' })
    const input = form.getByRole('textbox', { name: '新密码' })
    await input.fill('draft-for-this-form')
    await page.evaluate(() => window.fakeHost.emit('account', {
      type: 'session-expired', sessionRevision: 2, notice: { expiredUserId: 7, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' },
    }))
    const prompt = page.getByRole('dialog', { name: '重新登录' })
    await prompt.waitFor()
    assert.equal(await form.isVisible(), false)
    await page.evaluate(async () => {
      const { data } = await window.xingmangUi.account.getSession()
      window.fakeHost.emit('account', { type: 'session-changed', sessionRevision: 3, session: { ...data, sessionRevision: 3 } })
    })
    await prompt.waitFor({ state: 'detached' })
    await form.waitFor()
    assert.equal(await input.inputValue(), 'draft-for-this-form')
    assert.deepEqual(await called(page, 'changePassword'), [])
  })

  check('finishing a two-factor renewal returns to the same open settings draft', async (page) => {
    await openSettings(page, {}, '对话偏好')
    await settings(page).getByRole('button', { name: '编辑' }).click()
    const editor = page.getByRole('dialog', { name: '自定义指令' })
    const input = editor.getByRole('textbox', { name: '自定义指令' })
    await input.fill('同一个账号接着写')
    await page.evaluate(() => {
      window.xingmangUi.account.reauthenticate = async () => ({ ok: true, data: { status: 'needs-two-factor' } })
      window.fakeHost.emit('account', { type: 'session-expired', sessionRevision: 2, notice: { expiredUserId: 7, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' } })
    })
    const prompt = page.getByRole('dialog', { name: '重新登录' })
    await prompt.getByRole('textbox', { name: '密码' }).fill('fixture')
    await prompt.getByRole('button', { name: '登录', exact: true }).click()
    const confirm = page.getByRole('dialog', { name: '继续登录' })
    await confirm.or(page.getByRole('heading', { name: '两步验证' })).waitFor()
    assert.equal(await confirm.isVisible(), true)
    assert.match(await confirm.innerText(), /自定义指令还没保存/)
    assert.doesNotMatch(await confirm.innerText(), /同一个账号接着写/)
    await confirm.getByRole('button', { name: '继续' }).click()
    await page.getByRole('heading', { name: '两步验证' }).waitFor()
    await page.keyboard.press('Control+k')
    assert.equal(await editor.isVisible(), false)
    await page.locator('[data-login-field="c6"]').fill('123456')
    await page.locator('.login-form').waitFor({ state: 'detached' })
    await page.locator('.xm-sidebar').waitFor()
    assert.equal(await page.getByRole('dialog', { name: '搜索' }).count(), 0)
    assert.equal(await editor.count(), 1)
    assert.equal(await input.inputValue(), '同一个账号接着写')
  })

  check('an expired session keeps the open instructions editor only for its original owner', async (page) => {
    await openSettings(page, {}, '对话偏好')
    await settings(page).getByRole('button', { name: '编辑' }).click()
    const editor = page.getByRole('dialog', { name: '自定义指令' })
    const input = editor.getByRole('textbox', { name: '自定义指令' })
    const draft = '先问我想要的格式'
    await input.fill(draft)
    const expire = (revision) => page.evaluate((sessionRevision) => window.fakeHost.emit('account', {
      type: 'session-expired', sessionRevision, notice: { expiredUserId: 7, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' },
    }), revision)
    const signIn = (id, revision) => page.evaluate(async ([userId, sessionRevision]) => {
      const { data } = await window.xingmangUi.account.getSession()
      window.fakeHost.emit('account', { type: 'session-changed', sessionRevision, session: { ...data, sessionRevision, account: { ...data.account, userId } } })
    }, [id, revision])
    const prompt = page.getByRole('dialog', { name: '重新登录' })
    await expire(2)
    await prompt.waitFor()
    assert.equal(await prompt.evaluate((dialog) => dialog.contains(document.activeElement)), true)
    await signIn(7, 3)
    await prompt.waitFor({ state: 'detached' })
    assert.equal(await editor.count(), 1)
    assert.equal(await input.inputValue(), draft)
    await expire(4)
    await prompt.waitFor()
    await signIn(8, 5)
    await prompt.waitFor({ state: 'detached' })
    assert.equal(await settings(page).count(), 0)
    assert.deepEqual(await called(page, 'saveInstructions'), [])
  })

  check('global search opens a loaded setting without changing it and excludes unavailable settings', async (page) => {
    await openHost(page, { unavailable: ['launchAtLogin'], capabilities: { supportsLoginDevices: false } })
    await page.keyboard.press('Control+k')
    const search = page.getByRole('dialog', { name: '搜索' })
    const input = search.getByRole('combobox')
    await input.fill('记住密码')
    assert.equal(await search.getByRole('option', { name: /记住密码/ }).count(), 1)
    for (const query of ['电脑操控', '开机启动', '登录设备', '企业网络证书']) {
      await input.fill(query)
      assert.equal(await search.getByRole('option').count(), 0, query)
    }
    await input.fill('记住密码')
    await input.press('Enter')
    const hit = settings(page).locator('.xm-setting-hit')
    await hit.waitFor()
    assert.match(await hit.innerText(), /这台电脑已记住密码/)
    assert.equal(await hit.getByRole('switch').count(), 0)
    await hit.getByRole('button', { name: '清除已记住的密码' }).waitFor()
    assert.deepEqual(await called(page, 'clearRemembered'), [])
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+,')
    await settings(page).getByRole('heading', { name: '账号资料' }).waitFor()
    assert.equal(await hit.count(), 0)
  })

  check('a proxy search opens network settings without changing the connection', async (page) => {
    await openHost(page)
    await page.keyboard.press('Control+k')
    const search = page.getByRole('dialog', { name: '搜索' })
    const input = search.getByRole('combobox')
    await input.fill('代理')
    await search.getByRole('option', { name: /网络设置/ }).waitFor()
    await input.press('Enter')
    await settings(page).getByRole('heading', { name: '网络设置' }).waitFor()
    assert.deepEqual(await called(page, 'updateSettings'), [])
  })

  check('settings search excludes unregistered domains and disabled notification details', async (page) => {
    await openHost(page, { domains: ['settings', 'deviceData'] })
    await page.keyboard.press('Control+k')
    const search = page.getByRole('dialog', { name: '搜索' })
    const input = search.getByRole('combobox')
    for (const query of ['账号资料', '记住密码', 'API Key', '发票抬头', '素材文件夹', '版本更新', '余额充值']) {
      await input.fill(query)
      assert.equal(await search.getByRole('option').count(), 0, query)
    }
    await input.fill('桌面通知')
    await input.press('Enter')
    const dialog = settings(page)
    await dialog.getByRole('switch', { name: '桌面通知' }).click()
    await dialog.getByRole('switch', { name: '任务中断' }).waitFor({ state: 'detached' })
    for (const label of ['任务中断', '花费突然变多']) {
      await dialog.getByPlaceholder('搜索设置').fill(label)
      await dialog.getByText('没有相关设置').waitFor()
    }
  })

  check('the profile shows the account and renames it', async (page) => {
    await openSettings(page)
    await settings(page).getByText('demo@example.com').waitFor()
    await settings(page).getByText('Mac · Chrome').waitFor()
    await settings(page).getByRole('button', { name: '修改昵称' }).click()
    await settings(page).getByRole('textbox', { name: '昵称' }).fill('新名字')
    await settings(page).getByRole('button', { name: '通用设置' }).click()
    await settings(page).getByRole('button', { name: /账号资料/ }).click()
    assert.equal(await settings(page).getByRole('textbox', { name: '昵称' }).inputValue(), '新名字')
    await settings(page).getByRole('button', { name: '保存' }).click()
    await page.getByText('昵称已修改').waitFor()
    assert.deepEqual(await called(page, 'rename'), [[{ displayName: '新名字' }]])
  })

  check('clearing a remembered password leaves instructions instead of an unusable switch', async (page) => {
    await openSettings(page, { held: 'clearRemembered' })
    await settings(page).getByText('demo@example.com').waitFor()
    assert.equal(await settings(page).getByRole('switch', { name: '记住密码' }).count(), 0)
    const clear = settings(page).getByRole('button', { name: '清除已记住的密码' })
    await clear.evaluate((button) => { button.click(); button.click() })
    assert.equal(await clear.isDisabled(), true)
    await page.evaluate(() => window.fakeHost.release())
    await settings(page).getByText(/下次登录时勾选/).waitFor()
    assert.equal(await clear.count(), 0)
    assert.equal(await settings(page).getByRole('switch', { name: '记住密码' }).count(), 0)
    assert.deepEqual(await called(page, 'clearRemembered'), [[]])
  })

  check('clearing a remembered password keeps the profile mounted and the device list intact', async (page) => {
    await openSettings(page, { held: 'readAfterClear' })
    const device = settings(page).getByText('Mac · Chrome')
    await device.waitFor()
    await device.evaluate((row) => { window.fakeHost.shownDevice = row })
    await settings(page).getByRole('button', { name: '清除已记住的密码' }).click()
    // 本机回读还没完成或这一行已经就地更新，两种做法都不能让其余资料消失。
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'readAfterClear')
      || document.body.innerText.includes('下次登录时勾选'))
    await page.evaluate(() => window.fakeHost.release())
    await settings(page).getByText(/下次登录时勾选/).waitFor()
    assert.equal(await device.evaluate((row) => row === window.fakeHost.shownDevice), true)
    assert.deepEqual(await called(page, 'listLoginDevices'), [[]])
  })

  check('a failed remembered password read or clear never claims the password is gone', async (page) => {
    await openSettings(page, { rememberedReadFails: true })
    await settings(page).getByText('demo@example.com').waitFor()
    assert.equal(await settings(page).getByRole('switch', { name: '记住密码' }).count(), 0)
    assert.equal(await settings(page).getByText(/下次登录时勾选/).count(), 0)
    await settings(page).getByText(/暂时无法确认是否已记住密码/).waitFor()
    await openSettings(page, { clearFails: true })
    const clear = settings(page).getByRole('button', { name: '清除已记住的密码' })
    await clear.click()
    await page.getByText('密码未能清除，请重试').waitFor()
    assert.equal(await clear.isEnabled(), true)
    assert.equal(await settings(page).getByText(/下次登录时勾选/).count(), 0)
  })

  for (const stalledRead of ['profile', 'settings']) {
    check(`a stalled ${stalledRead} read can be retried without a late failure taking over`, async (page) => {
      await openSettings(page, { stalledRead }, stalledRead === 'profile' ? undefined : '通用设置')
      await settings(page).getByRole('alert').filter({ hasText: '读取超时' }).waitFor()
      await page.evaluate(() => window.fakeHost.reconnect())
      await settings(page).getByRole('button', { name: '重试' }).click()
      const ready = settings(page).getByText(stalledRead === 'profile' ? 'demo@example.com' : '关闭窗口时').first()
      await ready.waitFor()
      await page.evaluate(() => {
        window.fakeHost.release()
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })
      assert.equal(await ready.isVisible(), true)
      assert.equal(await settings(page).getByText('旧的读取失败').count(), 0)
    })
  }

  check('a profile that could not be read can be read again', async (page) => {
    await openSettings(page, { profileFails: true })
    await settings(page).getByText('网络连接失败，请稍后重试。').waitFor()
    await page.evaluate(() => window.fakeHost.reconnect())
    await settings(page).getByRole('button', { name: '重试' }).click()
    await settings(page).getByText('demo@example.com').waitFor()
  })

  check('a preset avatar and a cropped photo are saved as small pictures and shown at once', async (page) => {
    await openSettings(page)
    await settings(page).getByRole('button', { name: '更换头像' }).click()
    const dialog = page.getByRole('dialog', { name: '更换头像' })
    await dialog.getByRole('button', { name: '白鹤' }).click()
    await dialog.getByRole('button', { name: '保存' }).click()
    await page.waitForFunction(() => document.querySelector('.account-avatar img')?.src.startsWith('data:image/png'))

    await settings(page).getByRole('button', { name: '更换头像' }).click()
    const photo = await page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 900
      canvas.height = 600
      const context = canvas.getContext('2d')
      context.fillStyle = '#c00'
      context.fillRect(0, 0, 900, 600)
      return canvas.toDataURL('image/jpeg').split(',')[1]
    })
    await dialog.locator('input[type=file]').setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(photo, 'base64') })
    await dialog.getByRole('img', { name: /拖动图片/ }).locator('img').waitFor()
    assert.match(await dialog.getByRole('img', { name: /拖动图片/ }).locator('img').getAttribute('src'), /^data:/)
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.waitFor({ state: 'detached' })
    const saved = await called(page, 'setAvatar')
    assert.deepEqual(saved[0], [{ kind: 'preset', id: 'crane' }])
    assert.equal(saved[1][0].kind, 'image')
    const drawn = await page.evaluate(async (url) => {
      const image = new Image()
      image.src = url
      await image.decode()
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0)
      return { width: image.naturalWidth, height: image.naturalHeight, corner: context.getImageData(1, 1, 1, 1).data[0] }
    }, saved[1][0].imageUrl)
    assert.deepEqual([drawn.width, drawn.height, drawn.corner > 180], [256, 256, true])
  })

  check('a picture that cannot be read is refused and nothing is saved', async (page) => {
    await openSettings(page)
    await settings(page).getByRole('button', { name: '更换头像' }).click()
    const dialog = page.getByRole('dialog', { name: '更换头像' })
    await dialog.locator('input[type=file]').setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not a picture') })
    await dialog.getByText('图片已损坏，请更换图片').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '保存' }).isDisabled(), true)
    assert.deepEqual(await called(page, 'setAvatar'), [])
  })

  check('a wrong current password is marked on its own field', async (page) => {
    await openSettings(page)
    await settings(page).getByRole('button', { name: '修改密码' }).click()
    const dialog = page.getByRole('dialog', { name: '修改密码' })
    await dialog.getByRole('textbox', { name: '当前密码' }).fill('wrong-password')
    await dialog.getByRole('textbox', { name: '新密码' }).fill('new-password')
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.getByText('当前密码不正确。').waitFor()
    await dialog.getByRole('textbox', { name: '当前密码' }).fill('old-password')
    await dialog.getByRole('button', { name: '保存' }).click()
    await page.getByText('密码已修改').waitFor()
    assert.equal(await dialog.count(), 0)
  })

  check('passwords cannot be changed while a slow save is under way, and are kept when it fails', async (page) => {
    await openSettings(page, { held: 'changePassword' })
    await settings(page).getByRole('button', { name: '修改密码' }).click()
    const dialog = page.getByRole('dialog', { name: '修改密码' })
    const current = dialog.getByRole('textbox', { name: '当前密码' })
    const next = dialog.getByRole('textbox', { name: '新密码' })
    await current.fill('wrong-password')
    await next.fill('first-password')
    await next.press('Enter')
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'changePassword'))
    for (const field of [next, current]) {
      await field.click()
      await page.keyboard.type('later')
    }
    assert.equal(await next.inputValue(), 'first-password')
    assert.equal(await current.inputValue(), 'wrong-password')
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText('当前密码不正确。').waitFor()
    assert.equal(await next.inputValue(), 'first-password')
    await current.fill('old-password')
    await next.fill('second-password')
    await dialog.getByRole('button', { name: '保存' }).click()
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'changePassword').length === 2)
    await page.evaluate(() => window.fakeHost.release())
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual((await called(page, 'changePassword')).map(([{ newPassword }]) => newPassword), ['first-password', 'second-password'])
  })

  check('a picture cannot be changed while a slow save is under way, and is kept when it fails', async (page) => {
    await openSettings(page, { held: 'setAvatar', avatarFails: true })
    await settings(page).getByRole('button', { name: '更换头像' }).click()
    const dialog = page.getByRole('dialog', { name: '更换头像' })
    const picture = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 900
      canvas.height = 600
      canvas.getContext('2d').fillRect(0, 0, 900, 600)
      return canvas.toDataURL('image/png').split(',')[1]
    })
    const file = (name) => ({ name, mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') })
    await dialog.locator('input[type=file]').setInputFiles(file('first.png'))
    const crop = dialog.getByRole('img', { name: /拖动图片/ })
    await page.waitForFunction(() => document.querySelector('.account-crop img')?.style.visibility !== 'hidden')
    const save = dialog.getByRole('button', { name: '保存' })
    await save.click()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'setAvatar'))
    const place = () => crop.locator('img').evaluate((image) => [image.style.cssText, image.src.length])
    const before = await place()
    await crop.press('ArrowLeft')
    await crop.hover()
    await page.mouse.wheel(0, -200)
    await page.mouse.down()
    await page.mouse.move(500, 300)
    await page.mouse.up()
    // 选文件的窗口是保存以前打开的，保存期间才选好，也不能换。
    await dialog.locator('input[type=file]').setInputFiles(file('second.png'))
    await crop.evaluate((box, data) => {
      const transfer = new DataTransfer()
      transfer.items.add(new File([Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0))], 'third.png', { type: 'image/png' }))
      box.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    }, picture)
    assert.deepEqual(await place(), before)
    for (const control of [dialog.getByRole('button', { name: '白鹤' }), dialog.getByRole('button', { name: '重新选择' }), dialog.getByRole('button', { name: /使用昵称首字/ }), dialog.getByRole('slider', { name: '缩放' })]) assert.equal(await control.isDisabled(), true)
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText('头像未能保存').waitFor()
    assert.deepEqual(await place(), before)
    await dialog.getByRole('button', { name: '白鹤' }).click()
    await save.click()
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'setAvatar').length === 2)
    await page.evaluate(() => window.fakeHost.release())
    await dialog.waitFor({ state: 'detached' })
  })

  check('another device is signed out only after confirming', async (page) => {
    await openSettings(page)
    await settings(page).getByRole('button', { name: '退出 Mac · Chrome' }).click()
    assert.deepEqual(await called(page, 'revoke'), [])
    await settings(page).getByRole('button', { name: '确认退出' }).click()
    await settings(page).getByText('Mac · Chrome').waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'revoke'), [[{ deviceSessionId: 'other' }]])
  })

  async function resetFromSettings(page) {
    await settings(page).getByRole('button', { name: '修改密码' }).click()
    const dialog = page.getByRole('dialog', { name: '修改密码' })
    await dialog.getByRole('button', { name: '忘记密码？' }).click()
    await dialog.getByRole('textbox', { name: '邮件里的链接' }).fill(`https://xm.solov.cc/user/reset?email=demo@example.com&token=${'a'.repeat(32)}`)
    await dialog.getByLabel('新密码').fill('new-password-1')
    await dialog.getByRole('button', { name: '保存' }).click()
    return page.getByRole('dialog', { name: '两步验证' })
  }

  check('a password reset with two-factor finishes in the settings, and leaving it says what happened', async (page) => {
    await openSettings(page)
    let code = await resetFromSettings(page)
    await code.getByLabel('验证码').fill('000000')
    await code.getByRole('button', { name: '验证' }).click()
    await code.getByText('验证码不正确').waitFor()
    await code.getByRole('button', { name: '取消' }).click()
    await page.getByText('原密码已失效').waitFor()
    code = await resetFromSettings(page)
    await code.getByLabel('验证码').fill('123456')
    await code.getByRole('button', { name: '验证' }).click()
    await page.getByText('密码已重置').waitFor()
    assert.equal((await called(page, 'cancelCode')).length, 1)
  })

  check('a new password that was not set can be set again without the old one', async (page) => {
    await openSettings(page, { pendingNewPasswordSetup: true })
    await settings(page).getByText('新密码尚未设置成功').waitFor()
    await settings(page).getByRole('button', { name: '设置新密码' }).click()
    const dialog = page.getByRole('dialog', { name: '设置新密码' })
    assert.equal(await dialog.getByLabel('当前密码').count(), 0)
    await dialog.getByRole('button', { name: '复制临时密码' }).click()
    await dialog.getByLabel('新密码').fill('new-password-1')
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal((await called(page, 'copyTemporary')).length, 1)
    assert.deepEqual(await called(page, 'changePassword'), [[{ useResetTemporaryCredential: true, newPassword: 'new-password-1' }]])
  })

  const askToClose = (page, requestId) => page.evaluate((id) => window.fakeHost.emit('closeWindow', { type: 'close-asked', requestId: id, runningTaskCount: 2 }), requestId)

  check('the close dialog explains interrupted work only on quit and needs no second question', async (page) => {
    await openHost(page)
    const warning = '正在进行的任务可能已扣费。安装会中断，下次需要重新下载并安装。'
    await page.evaluate((quitWarning) => window.fakeHost.emit('closeWindow', {
      type: 'close-asked', requestId: 'work', runningTaskCount: 2, unsavedBoardCount: 1, quitWarning,
    }), warning)
    const dialog = page.getByRole('dialog', { name: '关闭窗口' })
    await dialog.getByText(/有 1 个画布还没存上/).waitFor()
    assert.equal(await dialog.getByText(warning).count(), 0)
    await dialog.getByRole('radio', { name: /退出星芒/ }).click()
    assert.equal(await dialog.getByText(warning).isVisible(), true)
    await dialog.getByRole('radio', { name: /继续进行/ }).click()
    assert.equal(await dialog.getByText(warning).count(), 0)
    await dialog.getByRole('radio', { name: /退出星芒/ }).click()
    await dialog.getByRole('button', { name: '确定' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'answerClose'), [[{ requestId: 'work', choice: 'quit', remember: false }]])
  })

  check('tray requests leave search and confirmations in place', async (page) => {
    const requestSettings = () => page.evaluate(async () => {
      window.fakeHost.emit('window', { type: 'page-requested', page: 'settings' })
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await openHost(page)
    await page.keyboard.press('Control+k')
    const search = page.getByRole('dialog', { name: '搜索', exact: true })
    await search.waitFor()
    await requestSettings()
    assert.equal(await search.count(), 1)
    assert.equal(await settings(page).count(), 0)
    await page.keyboard.press('Escape')
    await search.waitFor({ state: 'detached' })

    await askToClose(page, 'before-settings')
    const closing = page.getByRole('dialog', { name: '关闭窗口' })
    await closing.waitFor()
    await requestSettings()
    assert.equal(await closing.count(), 1)
    assert.equal(await settings(page).count(), 0)
    await page.keyboard.press('Escape')
    await closing.waitFor({ state: 'detached' })

    await requestSettings()
    await settings(page).getByRole('button', { name: '退出登录' }).click()
    const confirm = page.getByRole('dialog', { name: '退出登录' })
    await confirm.waitFor()
    await requestSettings()
    assert.equal(await confirm.count(), 1)
    assert.deepEqual(await called(page, 'logout'), [])
    await page.keyboard.press('Escape')
    await confirm.waitFor({ state: 'detached' })
    await settings(page).waitFor()
  })

  const notificationSetup = { domains: ['avatars', 'settings', 'messages', 'closeWindow', 'updates'] }
  const settle = (page) => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

  async function clickConversationNotice(page) {
    await page.evaluate(() => window.fakeHost.requestConversation('finished'))
    await settle(page)
    // 启动时空取一次，点击时再取一次。取走以后主程序不会重发。
    assert.equal((await called(page, 'takeRequested')).length, 2)
    assert.deepEqual(await called(page, 'getConversation'), [])
  }

  async function expectRequestedConversation(page) {
    await page.getByText('通知里的回复', { exact: true }).waitFor()
    assert.deepEqual(await called(page, 'getConversation'), [[{ conversationId: 'finished' }]])
    assert.equal((await called(page, 'takeRequested')).length, 2)
  }

  check('a tray update request changes the current settings window but leaves a confirmation alone', async (page) => {
    for (const platform of ['windows', 'macos']) {
      await openSettings(page, { platform }, '通用设置')
      const original = await settings(page).elementHandle()
      const updates = () => page.evaluate(() => window.fakeHost.emit('window', { type: 'page-requested', page: 'updates' }))
      await askToClose(page, 'before-updates')
      const closing = page.getByRole('dialog', { name: '关闭窗口' })
      await closing.waitFor()
      await updates()
      await settle(page)
      assert.equal(await closing.count(), 1)
      await page.keyboard.press('Escape')
      await closing.waitFor({ state: 'detached' })
      await settings(page).getByRole('heading', { name: '通用设置' }).waitFor()
      await updates()
      // 换到这一页以后还要读两份状态才画出按钮，数两帧不够，慢机器上会抢在前面。
      await settings(page).getByRole('button', { name: '检查更新' }).waitFor()
      assert.equal(await page.getByRole('dialog').count(), 1)
      assert.equal(await original.evaluate(element => element.isConnected), true)
    }
  })

  check('a conversation notice waits for a sign-out confirmation before opening the reply', async (page) => {
    await openSettings(page, notificationSetup)
    await settings(page).getByRole('button', { name: '退出登录' }).click()
    const confirm = page.getByRole('dialog', { name: '退出登录' })
    await confirm.waitFor()
    await clickConversationNotice(page)
    assert.equal(await confirm.count(), 1)
    await confirm.getByRole('button', { name: '取消' }).click()
    await expectRequestedConversation(page)
    assert.deepEqual(await called(page, 'logout'), [])
  })

  check('a conversation notice waits for the close question without switching the page underneath', async (page) => {
    await openHost(page, notificationSetup)
    await askToClose(page, 'before-reply')
    const closing = page.getByRole('dialog', { name: '关闭窗口' })
    await closing.waitFor()
    await clickConversationNotice(page)
    assert.equal(await closing.count(), 1)
    await page.keyboard.press('Escape')
    await expectRequestedConversation(page)
    assert.deepEqual(await called(page, 'answerClose'), [[{ requestId: 'before-reply', choice: 'cancel', remember: false }]])
  })

  check('a conversation notice arriving together with a close question waits until it is withdrawn', async (page) => {
    await openHost(page, notificationSetup)
    await page.evaluate(() => {
      window.fakeHost.emit('closeWindow', { type: 'close-asked', requestId: 'together', runningTaskCount: 2 })
      window.fakeHost.requestConversation('finished')
    })
    await page.getByRole('dialog', { name: '关闭窗口' }).waitFor()
    await settle(page)
    assert.deepEqual(await called(page, 'getConversation'), [])
    await page.evaluate(() => window.fakeHost.emit('closeWindow', { type: 'close-withdrawn', requestId: 'together' }))
    await expectRequestedConversation(page)
  })

  check('a conversation notice keeps an unfinished nickname across settings tabs until saved or cancelled', async (page) => {
    for (const action of ['保存', '取消']) {
      await openSettings(page, notificationSetup)
      await settings(page).getByRole('button', { name: '修改昵称' }).click()
      const name = settings(page).getByRole('textbox', { name: '昵称' })
      await name.fill('新昵称')
      if (action === '保存') await settings(page).getByRole('button', { name: '通用设置' }).click()
      await clickConversationNotice(page)
      if (action === '保存') await settings(page).getByRole('button', { name: /账号资料/ }).click()
      assert.equal(await name.inputValue(), '新昵称')
      await settings(page).getByRole('button', { name: action, exact: true }).click()
      await expectRequestedConversation(page)
      assert.deepEqual(await called(page, 'rename'), action === '保存' ? [[{ displayName: '新昵称' }]] : [])
    }
  })

  check('a conversation notice held for a dialog expires on account change', async (page) => {
    await openHost(page, notificationSetup)
    await askToClose(page, 'change-account')
    const closing = page.getByRole('dialog', { name: '关闭窗口' })
    await closing.waitFor()
    await clickConversationNotice(page)
    await page.evaluate(async () => {
      const session = (await window.xingmangUi.account.getSession()).data
      window.fakeHost.emit('account', { type: 'session-changed', sessionRevision: 2, session: {
        ...session, sessionRevision: 2, account: { userId: 8, username: 'lin', displayName: '小林', group: null },
      } })
    })
    await settle(page)
    await page.keyboard.press('Escape')
    await closing.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: /小林/ }).first().waitFor()
    await settle(page)
    assert.deepEqual(await called(page, 'getConversation'), [])
    assert.equal((await called(page, 'takeRequested')).length, 3)
  })

  check('closing the window asks once, over the settings too, and passes the answer on', async (page) => {
    await openSettings(page)
    await askToClose(page, 'first')
    const dialog = page.getByRole('dialog', { name: '关闭窗口' })
    await dialog.getByText('2 个任务继续进行').waitFor()
    assert.deepEqual(await called(page, 'confirmShown'), [[{ requestId: 'first' }]])
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await settings(page).waitFor()
    await askToClose(page, 'second')
    await dialog.getByRole('radio', { name: /退出星芒/ }).click()
    await dialog.getByText('不再询问').click()
    await dialog.getByRole('button', { name: '确定' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'answerClose'), [
      [{ requestId: 'first', choice: 'cancel', remember: false }],
      [{ requestId: 'second', choice: 'quit', remember: true }],
    ])
  })

  check('a close question the system already took over goes away', async (page) => {
    await openSettings(page)
    await askToClose(page, 'late')
    const dialog = page.getByRole('dialog', { name: '关闭窗口' })
    await dialog.waitFor()
    await page.evaluate(() => window.fakeHost.emit('closeWindow', { type: 'close-withdrawn', requestId: 'late' }))
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'answerClose'), [])
  })

  check('account changes check live background work even without an open conversation', async (page) => {
    await openHost(page)
    const work = ['多 AI 分工', 'AI 群聊', '自动任务', 'Bot', '邮件汇报']
    await page.evaluate((labels) => {
      const getSession = window.xingmangUi.account.getSession
      window.xingmangUi.account.getSession = async () => {
        const result = await getSession()
        return { ...result, data: { ...result.data, runningWork: labels.map((label) => ({ label, count: 1, mayCost: true })) } }
      }
    }, work)
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    const dialog = page.getByRole('dialog', { name: '退出登录' })
    await dialog.or(page.locator('.login-form')).first().waitFor()
    assert.deepEqual(await called(page, 'logout'), [])
    const warning = await dialog.innerText()
    for (const label of work) assert.ok(warning.includes(label), label)
    assert.match(warning, /可能已扣费/)
    await dialog.getByRole('button', { name: '取消' }).click()
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    const ask = page.getByRole('alertdialog', { name: '切换账号' })
    for (const target of [page.getByRole('menuitemradio', { name: /小林/ }), page.getByRole('menuitem', { name: '添加账号' })]) {
      await target.click()
      const message = await ask.innerText()
      for (const label of work) assert.ok(message.includes(label), label)
      assert.match(message, /可能已扣费/)
      await ask.getByRole('button', { name: '取消' }).click()
      assert.deepEqual(await called(page, 'switchAccount'), [])
    }
    await page.getByRole('menuitemradio', { name: /小林/ }).click()
    await ask.waitFor()
    await readTheQuestion(page)
    await ask.getByRole('button', { name: '继续切换' }).click()
    await page.getByText('已切换到 小林').waitFor()
    assert.deepEqual(await called(page, 'switchAccount'), [[{ savedAccountId: 's8' }]])
  })

  check('the switch result stays visible whichever arrives first, the answer or the new sign-in', async (page) => {
    await openHost(page)
    let userId = 7
    for (const order of ['event-first', 'answer-first']) {
      userId += 1
      await page.evaluate(({ order, userId }) => {
        const { account } = window.xingmangUi
        const { getSession } = account
        const signIn = async () => {
          const { data } = await getSession()
          const session = { ...data, sessionRevision: userId, account: { ...data.account, userId } }
          account.getSession = async () => ({ ok: true, data: session })
          window.fakeHost.emit('account', { type: 'session-changed', sessionRevision: userId, session })
        }
        account.switchSavedAccount = async () => {
          if (order === 'event-first') await signIn()
          else setTimeout(() => void signIn().then(() => { document.body.dataset.switched = 'late' }), 300)
          return { ok: true, data: { switched: true } }
        }
      }, { order, userId })
      await openAccountMenu(page)
      await page.getByTitle('切换账号').click()
      await page.getByRole('menuitemradio', { name: /小林/ }).click()
      if (order === 'answer-first') await page.locator('body[data-switched="late"]').waitFor()
      await page.getByText('已切换到 小林').waitFor()
      await page.getByText('已切换到 小林').waitFor({ state: 'detached' })
    }
  })

  check('failed activity reads do not sign out or switch, and closing the menu cancels a slow check', async (page) => {
    await openHost(page)
    await page.evaluate(() => {
      window.xingmangUi.account.getSession = async () => { throw new Error('disconnected') }
    })
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.getByText(/暂时无法确认哪些任务正在进行/).first().waitFor()
    assert.deepEqual(await called(page, 'logout'), [])
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    const other = page.getByRole('menuitemradio', { name: /小林/ })
    await other.click()
    await page.locator('.account-switcher-failure').filter({ hasText: '暂时无法确认哪些任务正在进行' }).waitFor()
    assert.deepEqual(await called(page, 'switchAccount'), [])
    await page.evaluate(() => {
      window.xingmangUi.account.getSession = () => new Promise(resolve => {
        window.finishCheck = () => resolve({ ok: true, data: { authenticated: true, runningWork: [] } })
      })
    })
    await other.click()
    await page.waitForFunction(() => typeof window.finishCheck === 'function')
    await page.keyboard.press('Escape')
    await other.waitFor({ state: 'detached' })
    await page.evaluate(() => window.finishCheck())
    await openAccountMenu(page)
    assert.deepEqual(await called(page, 'switchAccount'), [])
  })

  check('an install that carries on never holds up leaving and is told apart from the reply that stops', async (page) => {
    await openHost(page)
    const report = (runningWork) => page.evaluate((work) => {
      const { account } = window.xingmangUi
      window.readSession ??= account.getSession
      account.getSession = async () => {
        const result = await window.readSession()
        return { ...result, data: { ...result.data, runningWork: work } }
      }
    }, runningWork)
    const install = { label: '安装', count: 1, mayCost: false, keepsRunning: 1 }
    await report([{ label: '对话', count: 1, mayCost: true }, install])
    const dialog = page.getByRole('dialog', { name: '退出登录' })
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await dialog.getByText('对话 1 项还在进行，退出登录后将停止。正在进行的任务可能已扣费。安装 1 项会继续，不受影响。', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '取消' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'logout'), [])
    await report([install])
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.locator('.login-form').waitFor()
    assert.equal(await dialog.count(), 0)
    assert.equal((await called(page, 'logout')).length, 1)
  })

  check('signing out with finished works that have no folder yet says they are kept for this account', async (page) => {
    await openHost(page, { runningWork: [{ label: '生成好的作品', count: 2, mayCost: false, unsaved: true }] })
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    const dialog = page.getByRole('dialog', { name: '退出登录' })
    const warning = await dialog.innerText()
    assert.match(warning, /有 2 件生成好的作品还没存进素材文件夹。退出登录后先留着，重新登录这个账号会自动接着存；退出星芒 AI 就没了，重新生成会再扣费。/)
    assert.doesNotMatch(warning, /将停止|可能已扣费/)
    await dialog.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await called(page, 'logout'), [])
  })

  check('profile sign-out describes the work that will stop and keeps local-only work separate from charges', async (page) => {
    await openSettings(page, { runningWork: [{ label: '邮件汇报', count: 2, mayCost: false }] })
    await settings(page).getByRole('button', { name: '退出登录' }).click()
    const dialog = page.getByRole('dialog', { name: '退出登录' })
    const warning = await dialog.innerText()
    assert.match(warning, /邮件汇报/)
    assert.match(warning, /2/)
    assert.doesNotMatch(warning, /扣费/)
    await dialog.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await called(page, 'logout'), [])
  })

  check('the account menu confirms an active reply before signing out and allows cancellation', async (page) => {
    await openHost(page, { answering: true })
    await page.getByRole('button', { name: '历史对话' }).first().click()
    await page.getByRole('button', { name: '周报，更多' }).waitFor()
    const dialog = page.getByRole('dialog', { name: '退出登录' })
    const signOut = async () => {
      await openAccountMenu(page)
      await page.getByRole('menuitem', { name: '退出登录' }).click()
      await dialog.or(page.locator('.login-form')).first().waitFor()
    }
    await signOut()
    assert.deepEqual(await called(page, 'logout'), [])
    assert.match(await dialog.innerText(), /1 个进行中的任务将停止.*可能已扣费/)
    await dialog.getByRole('button', { name: '取消' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'logout'), [])
    await signOut()
    await dialog.getByRole('button', { name: '退出登录' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal((await called(page, 'logout')).length, 1)
  })

  check('the account menu still signs out directly when the last reply has finished', async (page) => {
    await openHost(page, { answered: true })
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.locator('.login-form').waitFor()
    assert.equal((await called(page, 'logout')).length, 1)
  })

  check('signing out closes the settings', async (page) => {
    await openSettings(page)
    await settings(page).getByRole('button', { name: '退出登录' }).click()
    await page.getByRole('dialog', { name: '退出登录' }).getByRole('button', { name: '退出登录' }).click()
    await settings(page).waitFor({ state: 'detached' })
    assert.equal((await called(page, 'logout')).length, 1)
  })

  check('leaving for good from the settings also asks about the page underneath, once per place', async (page) => {
    await openHost(page, { domains: ['avatars', 'bots', 'settings', 'updates'], failedDomains: ['access'] })
    await page.getByRole('button', { name: /^Bot/ }).first().click()
    const description = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    await description.fill('每周五把三张销售表合成一份')
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    const keep = async () => {
      await question.getByRole('button', { name: '继续编辑' }).click()
      await question.waitFor({ state: 'detached' })
    }
    const drop = async (text) => {
      await question.getByText(text).waitFor()
      await readTheQuestion(page)
      await question.getByRole('button', { name: '不保存' }).click()
    }
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '设置' }).click()
    // 只关设置，底下那一页还在，不问。
    await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await settings(page).waitFor({ state: 'detached' })
    assert.equal(await question.count(), 0)
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '设置' }).click()

    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'ready', version: '1.0.1' }))
    const leaving = [['账号资料', '退出登录'], ['版本更新', '重启更新'], [/API Key/, '重新打开星芒']]
    for (const [section, button] of leaving) {
      await settings(page).getByRole('button', { name: section }).first().click()
      await settings(page).getByRole('button', { name: button, exact: true }).click()
      await question.getByText('Bot 的描述还没保存').waitFor()
      await keep()
    }
    for (const name of ['logout', 'install', 'restartApp']) assert.deepEqual(await called(page, name), [], name)

    // 设置里也写了一半：两处各问一次，都答应了才走。
    await settings(page).getByRole('button', { name: '对话偏好', exact: true }).click()
    await settings(page).getByRole('button', { name: '编辑' }).click()
    await page.getByRole('dialog', { name: '自定义指令' }).getByRole('textbox', { name: '自定义指令' }).fill('回答尽量简洁')
    await page.keyboard.press('Escape')
    await settings(page).getByRole('button', { name: '版本更新' }).click()
    await settings(page).getByRole('button', { name: '重启更新' }).click()
    await drop('自定义指令还没保存')
    await drop('Bot 的描述还没保存')
    await question.waitFor({ state: 'detached' })
    assert.equal((await called(page, 'install')).length, 1)
    // 没真的走成，写的字都还在。
    assert.equal(await description.inputValue(), '每周五把三张销售表合成一份')
  })

  check('Mac View menu zoom follows the appearance setting, including rapid commands and reset', async (page) => {
    await openSettings(page, { platform: 'macos' }, '外观设置')
    const scale = settings(page).getByRole('radiogroup', { name: '界面大小' })
    const selected = (name) => scale.getByRole('radio', { name, checked: true }).waitFor()
    const menu = (...shortcuts) => page.evaluate((values) => {
      for (const shortcut of values) window.fakeHost.emit('window', { type: 'scale-requested', shortcut })
    }, shortcuts)
    await selected('100%')
    await menu('larger', 'larger')
    await selected('125%')
    await menu('larger', 'smaller')
    await selected('110%')
    await scale.getByRole('radio', { name: '90%' }).click()
    await page.waitForFunction(() => window.fakeHost.settings().scale === '90')
    await menu('smaller', 'reset')
    await selected('100%')
    assert.deepEqual(await called(page, 'updateSettings'), ['110', '125', '110', '90', '100'].map((scale) => [{ scale }]))
  })

  check('Mac View menu zoom recovers after a stalled read without applying the old command', async (page) => {
    await openHost(page, { platform: 'macos', stalledRead: 'settings' })
    await page.evaluate(() => window.fakeHost.emit('window', { type: 'scale-requested', shortcut: 'smaller' }))
    await page.getByText('读取超时，请重试。', { exact: true }).waitFor()
    assert.deepEqual(await called(page, 'updateSettings'), [])
    await page.evaluate(() => {
      window.fakeHost.reconnect()
      window.fakeHost.emit('window', { type: 'scale-requested', shortcut: 'larger' })
    })
    await page.waitForFunction(() => window.fakeHost.settings().scale === '110')
    await page.evaluate(() => window.fakeHost.release())
    assert.deepEqual(await called(page, 'updateSettings'), [[{ scale: '110' }]])
    assert.equal(await page.getByText('旧的读取失败').count(), 0)
  })

  check('Mac View menu zoom reports a failed save and leaves the previous scale selected', async (page) => {
    await openSettings(page, { platform: 'macos', saveFails: true, saveFailureMessage: '界面大小没有保存成功' }, '外观设置')
    const selected = settings(page).getByRole('radio', { name: '100%', checked: true })
    await selected.waitFor()
    await page.evaluate(() => window.fakeHost.emit('window', { type: 'scale-requested', shortcut: 'smaller' }))
    await page.getByText('界面大小没有保存成功').waitFor()
    assert.deepEqual(await called(page, 'updateSettings'), [[{ scale: '90' }]])
    assert.equal(await selected.count(), 1)
  })

  check('changing an appearance setting applies it to the window', async (page) => {
    await openSettings(page, {}, '外观设置')
    const switches = [['减少动画', 'data-reduced-motion'], ['大字模式', 'data-large-text'], ['增强对比度', 'data-high-contrast']]
    for (const [name, attribute] of switches) {
      await settings(page).getByRole('switch', { name }).click()
      await page.waitForFunction((attribute) => document.documentElement.getAttribute(attribute) === 'true', attribute)
    }
    await settings(page).getByRole('switch', { name: '硬件加速' }).click()
    await settings(page).getByText('重启星芒后生效').waitFor()
    await settings(page).getByRole('button', { name: '恢复默认' }).click()
    await page.waitForFunction((attributes) => attributes.every((attribute) => !document.documentElement.hasAttribute(attribute)), switches.map(([, attribute]) => attribute))
    assert.deepEqual((await called(page, 'updateSettings')).slice(0, 4), [[{ reduceMotion: true }], [{ largeText: true }], [{ highContrast: true }], [{ hardwareAcceleration: false }]])
    assert.deepEqual((await called(page, 'updateSettings')).at(-1), [{ resetTextSize: true, theme: 'system', reduceMotion: false, highContrast: false }])
    assert.equal(await settings(page).getByRole('switch', { name: '硬件加速' }).getAttribute('aria-checked'), 'false')
    await settings(page).getByText('重启星芒后生效').waitFor()
  })

  check('resetting appearance restores the system text size on a large text computer', async (page) => {
    await openSettings(page, { largeTextByDefault: true, deviceSettings: { scale: '125', hardwareAcceleration: false } }, '外观设置')
    const panel = settings(page)
    await panel.getByRole('button', { name: '恢复默认' }).click()
    await panel.getByRole('switch', { name: '大字模式', checked: true }).waitFor()
    await panel.getByRole('radio', { name: '100%', checked: true }).waitFor()
    assert.equal(await panel.getByRole('switch', { name: '硬件加速' }).getAttribute('aria-checked'), 'false')
    assert.deepEqual(await called(page, 'updateSettings'), [[{ theme: 'system', resetTextSize: true, reduceMotion: false, highContrast: false }]])
  })

  check('balance and spending alerts are independent across a master switch cycle', async (page) => {
    await openSettings(page, {}, '通用设置')
    const panel = settings(page)
    const toggle = (name) => panel.getByRole('switch', { name, exact: true })
    await toggle('余额不足').click()
    assert.equal(await toggle('花费突然变多').getAttribute('aria-checked'), 'true')
    await toggle('桌面通知').click()
    assert.equal(await toggle('花费突然变多').count(), 0)
    await toggle('桌面通知').click()
    assert.equal(await toggle('余额不足').getAttribute('aria-checked'), 'false')
    await toggle('花费突然变多').click()
    await toggle('余额不足').click()
    assert.equal(await toggle('花费突然变多').getAttribute('aria-checked'), 'false')
    assert.deepEqual(await called(page, 'updateSettings'), [
      [{ notifyLowBalance: false }], [{ desktopNotifications: false }], [{ desktopNotifications: true }], [{ notifyHighSpend: false }], [{ notifyLowBalance: true }],
    ])
  })

  check('mixed notification choices survive the master switch until explicitly changed', async (page) => {
    await openSettings(page, { partialNotifications: ['notifyTaskAttention', 'notifyInstallResults'] }, '通用设置')
    const panel = settings(page)
    const master = panel.getByRole('switch', { name: '桌面通知' })
    const partial = panel.getByText('部分开启', { exact: true })
    await partial.first().waitFor()
    assert.equal(await partial.count(), 2)
    await master.click()
    await partial.first().waitFor({ state: 'hidden' })
    await master.click()
    await partial.first().waitFor()
    assert.equal(await partial.count(), 2)
    await panel.getByRole('button', { name: '任务完成或需要确认全部开启' }).click()
    await panel.getByRole('switch', { name: '任务完成或需要确认', checked: true }).waitFor()
    assert.equal(await partial.count(), 1)
    await panel.getByRole('button', { name: '安装与更新结果全部关闭' }).click()
    await panel.getByRole('switch', { name: '安装与更新结果', checked: false }).waitFor()
    assert.deepEqual(await called(page, 'updateSettings'), [
      [{ desktopNotifications: false }], [{ desktopNotifications: true }], [{ notifyTaskAttention: true }], [{ notifyInstallResults: false }],
    ])
  })

  check('a legacy Claude write preference can be changed without touching the signature switch', async (page) => {
    await openSettings(page, { deviceSettings: { claudeWritesInsideProject: true } }, '对话偏好')
    const panel = settings(page)
    await panel.getByRole('switch', { name: '只在项目文件夹内写入', checked: true }).click()
    await panel.getByRole('switch', { name: '只在项目文件夹内写入', checked: false }).waitFor()
    assert.deepEqual(await called(page, 'updateSettings'), [[{ claudeWritesInsideProject: false }]])
  })

  for (const [status, message] of [
    ['enabled', '已应用，写入限制已开启'],
    ['personal-disabled', '沿用个人设置，写入限制已关闭'],
    ['later', '仅保存了偏好'],
  ]) {
    check(`Claude write boundary shows ${status} after saving and reopening preferences`, async (page) => {
      await openSettings(page, { claudeWriteBoundary: 'disabled', writeBoundaryAfterSave: status }, '对话偏好')
      const panel = settings(page)
      const toggle = panel.getByRole('switch', { name: '只在项目文件夹内写入' })
      await toggle.click()
      await panel.getByText(message, { exact: false }).first().waitFor()
      await panel.getByRole('button', { name: '外观设置', exact: true }).click()
      await panel.getByRole('button', { name: '对话偏好', exact: true }).click()
      await panel.getByText(message, { exact: false }).first().waitFor()
      assert.equal(await toggle.getAttribute('aria-checked'), 'true')
      if (status !== 'enabled') assert.doesNotMatch(await panel.innerText(), /已应用，写入限制已开启/)
      assert.deepEqual(await called(page, 'updateSettings'), [[{ claudeWritesInsideProject: true }]])
    })
  }

  check('reducing motion stops window animations and resetting still respects the system', async (page) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await openSettings(page, {}, '外观设置')
    const toggle = settings(page).getByRole('switch', { name: '减少动画' })
    const motion = () => page.evaluate(() => {
      const probe = document.createElement('div')
      probe.style.cssText = 'animation: xm-rise 2s; transition: opacity 2s'
      document.querySelector('.xm-app').append(probe)
      const style = getComputedStyle(probe)
      const result = [style.animationName, style.transitionProperty]
      probe.remove()
      return result
    })
    await toggle.waitFor()
    assert.deepEqual(await motion(), ['xm-rise', 'opacity'])
    await toggle.click()
    await page.waitForFunction(() => document.documentElement.dataset.reducedMotion === 'true')
    assert.deepEqual(await motion(), ['none', 'none'])
    await settings(page).getByRole('button', { name: '恢复默认' }).click()
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-reduced-motion'))
    assert.deepEqual(await motion(), ['xm-rise', 'opacity'])
    await page.emulateMedia({ reducedMotion: 'reduce' })
    assert.deepEqual(await motion(), ['none', 'none'])
  })

  check('a setting that was not saved goes back and says so', async (page) => {
    // 存的结果先扣着：不扣的话 60 毫秒就退回去，机器慢一点，下一句看到的已经是退回以后的样子。
    await openSettings(page, { held: 'updateSettings', saveFails: true }, '网络设置')
    await settings(page).getByRole('radio', { name: '线路 2' }).click()
    assert.equal(await settings(page).getByRole('radio', { name: '线路 2' }).getAttribute('aria-checked'), 'true')
    await page.evaluate(() => window.fakeHost.release())
    await page.getByText('设置未能保存，请稍后重试。').waitFor()
    assert.equal(await settings(page).getByRole('radio', { name: '自动' }).first().getAttribute('aria-checked'), 'true')
  })

  for (const leave of ['closing the dialog', 'switching sections']) {
    check(`a regular setting still reports a failed save after ${leave}`, async (page) => {
      const message = '线路没有保存成功，请重试'
      await openSettings(page, { held: 'updateSettings', saveFails: true, saveFailureMessage: message }, '网络设置')
      const panel = settings(page)
      await panel.getByRole('radio', { name: '线路 2' }).click()
      if (leave === 'closing the dialog') {
        await panel.getByRole('button', { name: '关闭', exact: true }).click()
        await panel.waitFor({ state: 'detached' })
      } else {
        await panel.getByRole('button', { name: '外观设置', exact: true }).click()
        await panel.getByRole('switch', { name: '大字模式' }).waitFor()
      }
      await page.evaluate(() => window.fakeHost.release())
      await page.getByRole('status').getByText(message, { exact: true }).waitFor()
      assert.deepEqual(await called(page, 'updateSettings'), [[{ route: 'route-2' }]])
      if (leave === 'closing the dialog') assert.equal(await panel.count(), 0)
      else assert.equal(await panel.getByRole('switch', { name: '大字模式' }).count(), 1)
    })
  }

  check('a regular setting drops a failed choice after the same account renews its session', async (page) => {
    await openSettings(page, { held: 'updateSettings', saveFails: true }, '网络设置')
    const panel = settings(page)
    await panel.getByRole('radio', { name: '线路 2' }).click()
    await page.evaluate(async () => {
      const { data } = await window.xingmangUi.account.getSession()
      window.fakeHost.emit('account', { type: 'session-changed', sessionRevision: 2, session: { ...data, sessionRevision: 2 } })
    })
    await settle(page)
    await page.evaluate(() => window.fakeHost.release())
    await page.getByRole('status').getByText('设置未能保存，请稍后重试。').waitFor()
    assert.equal(await panel.getByRole('radio', { name: '自动' }).first().getAttribute('aria-checked'), 'true')
  })

  check('a regular setting warns and rolls back before the failed save can be rechecked', async (page) => {
    await openSettings(page, { failFirstRoute: true }, '网络设置')
    const panel = settings(page)
    await panel.getByRole('radio', { name: '线路 1' }).click()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'heldRouteRead'))
    await settle(page)
    assert.deepEqual(await page.locator('.xm-toast').allTextContents(), ['线路没有保存成功，请重试'])
    assert.equal(await panel.getByRole('radio', { name: '自动' }).first().getAttribute('aria-checked'), 'true')
    await page.evaluate(() => window.fakeHost.release())
  })

  for (const late of ['failure recheck', 'successful reply']) {
    check(`a regular setting keeps a newer choice after a late ${late}`, async (page) => {
      const failed = late === 'failure recheck'
      await openSettings(page, failed ? { failFirstRoute: true } : { delayRouteReply: true }, '网络设置')
      const panel = settings(page)
      await panel.getByRole('radio', { name: '线路 1' }).click()
      if (failed) await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'heldRouteRead'))
      else await page.waitForFunction(() => window.fakeHost.settings().route === 'route-1')
      const second = panel.getByRole('radio', { name: '线路 2' })
      await second.click()
      await page.waitForFunction(() => window.fakeHost.settings().route === 'route-2')
      await settle(page)
      const before = await second.getAttribute('aria-checked')
      await page.evaluate(() => window.fakeHost.release())
      await settle(page)
      assert.deepEqual([before, await second.getAttribute('aria-checked')], ['true', 'true'])
      assert.deepEqual(await called(page, 'updateSettings'), [[{ route: 'route-1' }], [{ route: 'route-2' }]])
    })
  }

  check('settings this computer cannot change are not shown', async (page) => {
    await openSettings(page, { unavailable: ['launchAtLogin'] }, '通用设置')
    await settings(page).getByText('关闭窗口时').first().waitFor()
    assert.equal(await settings(page).getByRole('switch', { name: '开机自动启动' }).count(), 0)
  })

  check('unavailable statistics do not hide available privacy controls or send changes', async (page) => {
    await openSettings(page, { unavailable: ['shareUsageStatistics'] }, '数据隐私')
    const errors = settings(page).getByRole('switch', { name: '自动发送错误报告' })
    await errors.waitFor()
    assert.equal(await settings(page).getByRole('switch', { name: '匿名使用统计' }).count(), 0)
    await errors.click()
    assert.deepEqual(await called(page, 'updateSettings'), [[{ sendErrorReports: false }]])
    await openSettings(page, {}, '数据隐私')
    await settings(page).getByRole('switch', { name: '匿名使用统计' }).click()
    assert.deepEqual(await called(page, 'updateSettings'), [[{ shareUsageStatistics: false }]])
  })

  check('the working folder and the instructions are saved', async (page) => {
    await openSettings(page, {}, '对话偏好')
    await settings(page).getByRole('button', { name: '更改' }).click()
    await settings(page).getByText('示例项目').waitFor()
    await settings(page).getByRole('button', { name: '编辑' }).click()
    const dialog = page.getByRole('dialog', { name: '自定义指令' })
    await dialog.getByRole('textbox', { name: '自定义指令' }).fill('回答尽量简洁')
    await dialog.getByRole('button', { name: '保存' }).click()
    await settings(page).getByText('回答尽量简洁').waitFor()
    assert.deepEqual(await called(page, 'saveInstructions'), [[{ text: '回答尽量简洁' }]])
  })

  check('existing long instructions can be edited and saved up to the host limit', async (page) => {
    const instructions = '旧'.repeat(1800)
    await openSettings(page, { instructions }, '对话偏好')
    await settings(page).getByRole('button', { name: '编辑' }).click()
    const dialog = page.getByRole('dialog', { name: '自定义指令' })
    const input = dialog.getByRole('textbox', { name: '自定义指令' })
    const save = dialog.getByRole('button', { name: '保存' })
    assert.equal(await input.inputValue(), instructions)
    const limit = instructions + '🌟'.repeat(200)
    await input.fill(limit + '多')
    assert.equal(await save.isDisabled(), true)
    await input.fill(limit)
    assert.equal(await save.isEnabled(), true)
    assert.match(await dialog.innerText(), /2,000 \/ 2,000/)
    assert.match(await dialog.innerText(), /Claude Code.*Codex.*Grok/)
    assert.match(await dialog.innerText(), /不适用于内置 DeepSeek/)
    await save.click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'saveInstructions'), [[{ text: limit }]])
  })

  check('partly applied instructions can be written again without editing or automatic resubmission', async (page) => {
    await openSettings(page, { partialInstructions: true }, '对话偏好')
    await settings(page).getByRole('button', { name: '编辑' }).click()
    const dialog = page.getByRole('dialog', { name: '自定义指令' })
    const text = dialog.getByRole('textbox', { name: '自定义指令' })
    const draft = '保留我的写作习惯'
    await text.fill(draft)
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.getByText('已保存，但未能写入 Codex', { exact: false }).waitFor()
    assert.deepEqual(await called(page, 'saveInstructions'), [[{ text: draft }]])
    assert.equal(await dialog.getByRole('button', { name: '重试写入' }).count(), 1)
    assert.equal(await text.inputValue(), draft)
    await dialog.getByRole('button', { name: '重试写入' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'saveInstructions'), [[{ text: draft }], [{ text: draft }]])
    await settings(page).getByRole('button', { name: '编辑' }).click()
    assert.equal(await dialog.getByRole('button', { name: '保存' }).isDisabled(), true)
  })

  check('instructions half written are asked about before the settings close', async (page) => {
    await openSettings(page, {}, '对话偏好')
    const editor = page.getByRole('dialog', { name: '自定义指令' })
    const text = editor.getByRole('textbox', { name: '自定义指令' })
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    const close = () => settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await settings(page).getByRole('button', { name: '编辑' }).click()
    await text.fill('回答尽量简洁')
    await page.keyboard.press('Escape')
    await settings(page).getByText('有未保存的修改').waitFor()
    // 去看别的页不算离开，关设置才算。
    await settings(page).getByRole('button', { name: '通用设置', exact: true }).click()
    await close()
    await question.getByText('自定义指令还没保存').waitFor()
    await question.getByRole('button', { name: '继续编辑' }).click()
    await settings(page).getByRole('button', { name: '对话偏好', exact: true }).click()
    await settings(page).getByRole('button', { name: '编辑' }).click()
    assert.equal(await text.inputValue(), '回答尽量简洁')
    await page.keyboard.press('Escape')
    await close()
    await question.waitFor()
    await readTheQuestion(page)
    await question.getByRole('button', { name: '不保存' }).click()
    await settings(page).waitFor({ state: 'detached' })
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '设置' }).click()
    await settings(page).waitFor()
    await close()
    await settings(page).waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'saveInstructions'), [])
  })

  check('an automatic key can have its remaining dollars changed without losing the enable action', async (page) => {
    await openSettings(page, { exhaustedKey: true }, 'API Key')
    await settings(page).getByRole('button', { name: /停用和过期的/ }).click()
    const menu = settings(page).getByRole('button', { name: '更多 Codex（自动创建）' })
    assert.equal(await settings(page).getByRole('button', { name: '启用 Codex（自动创建）' }).count(), 0)
    await menu.click()
    assert.equal(await page.getByRole('menuitem', { name: '启用' }).count(), 0)
    await page.getByRole('menuitem', { name: '改额度' }).click()
    const dialog = page.getByRole('dialog', { name: '改额度' })
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.getByText('请输入大于 0 的美元金额').waitFor()
    assert.deepEqual(await called(page, 'changeQuota'), [])
    await dialog.getByRole('textbox', { name: '新的剩余额度（美元）' }).fill('0.0000001')
    await dialog.getByText('金额过小，请调高金额').waitFor()
    assert.doesNotMatch(await dialog.innerText(), /换算比例|四舍五入|整数额度/)
    await dialog.getByRole('button', { name: '保存' }).click()
    assert.deepEqual(await called(page, 'changeQuota'), [])
    await dialog.getByRole('textbox', { name: '新的剩余额度（美元）' }).fill('1000000001')
    await dialog.getByText('剩余额度不能超过 10 亿美元').waitFor()
    await dialog.getByRole('button', { name: '保存' }).click()
    assert.deepEqual(await called(page, 'changeQuota'), [])
    await dialog.getByRole('textbox', { name: '新的剩余额度（美元）' }).fill('2.25')
    await dialog.getByRole('button', { name: '保存' }).click()
    await page.getByText('额度已改，还没启用').waitFor()
    await settings(page).getByText(/剩余 \$2\.25/).waitFor()
    await settings(page).getByRole('button', { name: '启用 Codex（自动创建）' }).waitFor()
    assert.deepEqual(await called(page, 'changeQuota'), [[{ entryId: '1', sessionRevision: 1, unlimited: false, remainingAmount: 2.25 }]])
    assert.deepEqual(await called(page, 'enableAccess'), [])
  })

  check('historical API key edits account for usage and reject fractional overflow without sending changes', async (page) => {
    await openSettings(page, { quotaRules: { historical: true, unit: 1 } }, 'API Key')
    await settings(page).getByRole('button', { name: '更多 编辑器' }).click()
    await page.getByRole('menuitem', { name: '改额度' }).click()
    const dialog = page.getByRole('dialog', { name: '改额度' })
    const amount = dialog.getByRole('textbox', { name: '新的剩余额度（美元）' })
    await amount.fill('0.000000001')
    await dialog.getByText('金额最多支持 8 位小数').waitFor()
    await amount.press('Enter')
    await amount.fill('999999999999')
    await dialog.getByText('已用金额与剩余额度之和须小于 1 万亿美元', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '保存' }).click()
    assert.deepEqual(await called(page, 'changeQuota'), [])
    await amount.fill('0.00000001')
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'changeQuota'), [[{ entryId: '1', sessionRevision: 1, unlimited: false, remainingAmount: 1e-8 }]])
  })

  check('a failed model scope lookup can be retried without submitting or clearing the form', async (page) => {
    await openSettings(page, { scopesOffline: true }, 'API Key')
    await settings(page).getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    const name = dialog.getByRole('textbox', { name: '名称' })
    await name.fill('翻译软件')
    const period = dialog.getByRole('radio', { name: '90 天' })
    await period.click()
    const create = dialog.getByRole('button', { name: '创建' })
    assert.equal(await create.isDisabled(), true)
    assert.equal(await dialog.locator('.settings-key-choice').getByRole('alert').innerText(), '网络已断开，请检查网络连接。')
    await dialog.getByRole('button', { name: '重新读取' }).click()
    await dialog.getByRole('radio', { name: '全部模型' }).waitFor()
    assert.equal(await name.inputValue(), '翻译软件')
    assert.equal(await period.isChecked(), true)
    assert.equal(await create.isEnabled(), true)
    assert.equal((await called(page, 'listModelScopes')).length, 2)
    assert.deepEqual(await called(page, 'createAccess'), [])
  })

  check('an empty scope list is a successful read and cannot be submitted', async (page) => {
    await openSettings(page, { scopes: [] }, 'API Key')
    await settings(page).getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    await dialog.getByText('暂无可用模型').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '重新读取' }).count(), 0)
    assert.equal(await dialog.getByRole('button', { name: '创建' }).isDisabled(), true)
  })

  for (const historical of [false, true]) {
    check(`a new API key name is checked without truncation on the ${historical ? 'historical' : 'current'} site`, async (page) => {
      await openSettings(page, { quotaRules: { historical, unit: historical ? 1 : 500000 } }, 'API Key')
      await settings(page).getByText('尾号 7f21，已使用 $3.20').waitFor()
      await settings(page).getByRole('button', { name: '新建' }).click()
      const dialog = page.getByRole('dialog', { name: '新建 API Key' })
      const input = dialog.getByRole('textbox', { name: '名称' })
      const limit = historical ? 'W'.repeat(98) + '🌟' : 'W'.repeat(43) + '星🌟'
      await dialog.getByRole('radio', { name: '全部模型' }).waitFor()
      await input.fill(limit + '1')
      assert.equal(await input.inputValue(), limit + '1')
      assert.equal(await dialog.getByRole('button', { name: '创建' }).isDisabled(), true)
      await input.press('Enter')
      assert.deepEqual(await called(page, 'createAccess'), [])
      assert.match(await dialog.getByRole('alert').innerText(), historical ? /100/ : /中文最多 16 个字/)
      await input.fill(` ${limit} `)
      await dialog.getByRole('button', { name: '创建' }).click()
      await dialog.getByText(`${limit} 已创建`).waitFor()
      assert.equal(await dialog.locator('.settings-sub-body').evaluate((body) => body.scrollWidth <= body.clientWidth), true)
      assert.deepEqual(await called(page, 'createAccess'), [[{ name: limit, scopeId: 'default', validDays: null }]])
    })
  }

  check('a new API key name is rechecked in place when historical limits arrive late', async (page) => {
    await openSettings(page, { held: 'listAccess', quotaRules: { historical: true, unit: 1 } }, 'API Key')
    await settings(page).getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    const input = dialog.getByRole('textbox', { name: '名称' })
    const name = '星'.repeat(20)
    await dialog.getByRole('radio', { name: '图片' }).click()
    await input.fill(name)
    await input.press('Enter')
    assert.deepEqual(await called(page, 'createAccess'), [])
    assert.doesNotMatch(await dialog.getByRole('alert').innerText(), /名称过长/)
    assert.match(await dialog.getByRole('alert').innerText(), /暂未读到名称长度限制/)
    assert.equal(await dialog.getByRole('button', { name: '创建' }).isDisabled(), true)
    await page.evaluate(() => window.fakeHost.release())
    await page.locator('.settings-key-group').first().waitFor({ state: 'attached' })
    assert.equal(await input.inputValue(), name)
    assert.equal(await dialog.getByRole('alert').innerText(), '')
    await input.press('Enter')
    await dialog.getByText(`${name} 已创建`).waitFor()
    assert.deepEqual(await called(page, 'createAccess'), [[{ name, scopeId: 'media', validDays: null }]])
  })

  check('a pending API key creation cannot be dismissed or changed and a refusal allows correction', async (page) => {
    await openSettings(page, { held: 'createAccess', createFailsOnce: true }, 'API Key')
    await settings(page).getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    const input = dialog.getByRole('textbox', { name: '名称' })
    const cancel = dialog.getByRole('button', { name: '取消' })
    await input.fill('翻译')
    await dialog.getByRole('radio', { name: '图片' }).click()
    await dialog.getByRole('button', { name: '创建' }).click()
    assert.equal(await cancel.isDisabled(), true)
    assert.equal(await dialog.getByRole('button', { name: '关闭' }).count(), 0)
    assert.equal(await dialog.getByRole('button', { name: '正在创建' }).isDisabled(), true)
    assert.equal(await input.isEditable(), false)
    assert.equal(await dialog.getByRole('radio', { name: '全部模型' }).isDisabled(), true)
    assert.equal(await dialog.getByRole('radio', { name: '90 天' }).isDisabled(), true)
    await page.keyboard.press('Escape')
    await page.mouse.click(40, 120)
    await page.keyboard.press('Enter')
    assert.equal(await dialog.isVisible(), true)
    assert.deepEqual(await called(page, 'createAccess'), [[{ name: '翻译', scopeId: 'media', validDays: null }]])
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText('请换个名称再试').waitFor()
    assert.equal(await cancel.isEnabled(), true)
    assert.equal(await input.inputValue(), '翻译')
    assert.equal(await dialog.getByRole('radio', { name: '图片' }).isChecked(), true)
    await input.fill('翻译软件')
    await dialog.getByRole('radio', { name: '90 天' }).click()
    await dialog.getByRole('button', { name: '创建' }).click()
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText('翻译软件 已创建').waitFor()
    assert.deepEqual(await called(page, 'createAccess'), [
      [{ name: '翻译', scopeId: 'media', validDays: null }],
      [{ name: '翻译软件', scopeId: 'media', validDays: 90 }],
    ])
  })

  check('an API key is created, copied and tested without ever being shown', async (page) => {
    await openSettings(page, {}, 'API Key')
    await settings(page).getByText('尾号 7f21，已使用 $3.20').waitFor()
    await settings(page).getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    await dialog.getByRole('textbox', { name: '名称' }).fill('翻译软件')
    await dialog.getByRole('radio', { name: '图片' }).click()
    await dialog.getByRole('radio', { name: '90 天' }).click()
    await dialog.getByRole('button', { name: '创建' }).click()
    await dialog.getByText('翻译软件 已创建').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '显示 API Key' }).count(), 0)
    await dialog.getByRole('button', { name: '复制 API Key' }).click()
    await page.getByText('已复制，1 分钟后从剪贴板清除').waitFor()
    await dialog.getByRole('button', { name: '测试连接' }).click()
    await dialog.getByText('连接正常，412 毫秒').waitFor()
    await dialog.getByRole('button', { name: '完成' }).click()
    await settings(page).getByText('翻译软件').waitFor()
    assert.deepEqual(await called(page, 'createAccess'), [[{ name: '翻译软件', scopeId: 'media', validDays: 90 }]])
    assert.deepEqual(await called(page, 'copyAccess'), [[{ entryId: '9' }]])
  })

  check('every choice of a new API key is on screen in a short window, however many models there are', async (page) => {
    await openSettings(page, { scopes: ['默认模型', 'Claude 模型', 'GPT 模型', 'Grok 模型', 'Gemini 模型', '图片模型', '视频模型', '语音模型', '向量模型', '其他模型'].map((label, index) => ({ scopeId: String(index), label })) }, 'API Key')
    await page.setViewportSize({ width: 960, height: 560 })
    await settings(page).getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    await dialog.getByRole('radio', { name: 'Claude 模型' }).waitFor()
    assert.ok(await dialog.locator('.settings-sub-body').evaluate((body) => body.scrollHeight - body.clientHeight) <= 1)
    await dialog.getByRole('radio', { name: '其他模型' }).check()
    await dialog.getByRole('radio', { name: '90 天' }).click()
  })

  check('a stopped API key is enabled and a refused delete keeps it in the list', async (page) => {
    await openSettings(page, { removeFails: true }, 'API Key')
    await settings(page).getByRole('button', { name: /停用和过期的/ }).click()
    await settings(page).getByRole('button', { name: '启用 旧电脑' }).click()
    await settings(page).getByRole('button', { name: '旧电脑 的接入信息' }).waitFor()
    await settings(page).getByRole('button', { name: '更多 编辑器' }).click()
    assert.equal(await page.getByText('停用', { exact: true }).count(), 0)
    await page.getByRole('menuitem', { name: '删除' }).click()
    await settings(page).getByRole('button', { name: '删除', exact: true }).click()
    await settings(page).getByText('暂未删除').waitFor()
    assert.equal(await settings(page).getByText('使用中的软件将无法连接').count(), 1)
  })

  const problemNotice = (page) => page.getByRole('region', { name: '自动发送错误报告说明' })
  const reportingBrief = '出错时自动发送错误报告，不含对话、文件、账号和 API Key'
  const reportingExplanation = '两项都打开时，星芒才会在出错时自动发送问题编号和检查结果，方便我们尽快修好。报告还会说明哪一步没成、日期和次数、星芒版本和系统。此时每天的匿名使用统计也会带上问题编号和次数。不含对话、文件、账号和 API Key。'

  for (const signedOut of [true, false]) {
    check(`problem reporting is explained once ${signedOut ? 'on the sign-in screen' : 'after restoring a session'}`, async (page) => {
      await page.setViewportSize({ width: 960, height: 560 })
      await openHost(page, { signedOut, problemReportingNoticeShown: false })
      const notice = problemNotice(page)
      const sentence = notice.getByRole('status')
      assert.equal(await sentence.innerText(), reportingBrief)
      assert.equal(await notice.getByRole('button', { name: '查看' }).count(), 1)
      assert.equal(await sentence.evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight), true)
      if (signedOut) {
        const login = await page.locator('.login-panel').boundingBox()
        const info = await notice.boundingBox()
        assert.ok(info.x + info.width <= login.x, '首次说明不能遮住登录表单和底部操作')
      }
      // 还没显示够就不算说过。
      assert.deepEqual(await called(page, 'updateSettings'), [])
      await hurryNotices(page, async () => {
        await openHost(page, { signedOut, problemReportingNoticeShown: false })
        await notice.waitFor()
        await notice.waitFor({ state: 'detached' })
      })
      assert.deepEqual(await called(page, 'updateSettings'), [[{ problemReportingNoticeShown: true }]])
      await openHost(page, { signedOut, problemReportingNoticeShown: true })
      assert.equal(await problemNotice(page).count(), 0)
      assert.deepEqual(await called(page, 'updateSettings'), [])
    })
  }

  check('the sign-in notice opens only privacy controls and keeps both opt-outs after login', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openHost(page, { signedOut: true, problemReportingNoticeShown: false, domains: ['settings', 'storage', 'deviceData'] })
    const privacy = settings(page)
    const view = problemNotice(page).getByRole('button', { name: '查看' })
    await problemNotice(page).waitFor()
    assert.equal(await view.count(), 1)
    await view.click()
    await privacy.getByRole('heading', { name: '数据隐私' }).waitFor()
    await privacy.getByText(reportingExplanation).waitFor()
    assert.equal(await privacy.getByRole('switch').count(), 2)
    assert.doesNotMatch(await privacy.innerText(), /占用空间|素材文件夹|备份与迁移|工具配置备份|运行日志|账号资料/)
    for (const name of ['getStorageUsage', 'listBackups']) assert.deepEqual(await called(page, name), [])
    assert.deepEqual(await called(page, 'updateSettings'), [[{ problemReportingNoticeShown: true }]])
    await privacy.getByRole('button', { name: '查看隐私政策' }).click()
    assert.deepEqual(await called(page, 'openLink'), [[{ target: 'privacy' }]])
    const search = privacy.getByPlaceholder('搜索设置')
    for (const query of ['占用空间', '清理', '素材文件夹', '备份', '日志']) {
      await search.fill(query)
      assert.equal(await privacy.locator('.xm-setting-result').count(), 0, query)
    }
    await search.fill('错误上报')
    await search.press('Enter')
    await privacy.locator('.xm-setting-hit').filter({ hasText: '自动发送错误报告' }).waitFor()
    const names = ['自动发送错误报告', '匿名使用统计']
    for (const name of names) {
      await privacy.getByRole('switch', { name, checked: true }).click()
      await privacy.getByRole('switch', { name, checked: false }).waitFor()
    }
    await privacy.getByRole('button', { name: '关闭', exact: true }).click()
    await page.locator('.login-submit').click()
    await page.locator('.composer').waitFor()
    await page.keyboard.press('Control+Comma')
    await privacy.getByRole('button', { name: '数据隐私', exact: true }).click()
    await privacy.getByRole('button', { name: '查看备份' }).waitFor()
    for (const name of names) assert.equal(await privacy.getByRole('switch', { name, checked: false }).count(), 1)
    assert.equal(await problemNotice(page).count(), 0)
    assert.deepEqual(await called(page, 'updateSettings'), [[{ problemReportingNoticeShown: true }], [{ sendErrorReports: false }], [{ shareUsageStatistics: false }]])
  })

  check('a sign-in privacy request does not acknowledge a notice before the switches load', async (page) => {
    await openHost(page, { signedOut: true, problemReportingNoticeShown: false, domains: ['settings'] })
    await problemNotice(page).waitFor()
    await page.evaluate(() => window.fakeHost.holdSettings())
    await problemNotice(page).getByRole('button', { name: '查看' }).click()
    await settings(page).getByRole('heading', { name: '数据隐私' }).waitFor()
    assert.equal(await settings(page).getByRole('switch').count(), 0)
    assert.deepEqual(await called(page, 'updateSettings'), [])
    await page.evaluate(() => window.fakeHost.release())
    await settings(page).getByRole('switch', { name: '匿名使用统计' }).waitFor()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'updateSettings'))
    assert.deepEqual(await called(page, 'updateSettings'), [[{ problemReportingNoticeShown: true }]])
  })

  check('leaving before the privacy switches arrive keeps the sign-in notice pending', async (page) => {
    await openHost(page, { signedOut: true, problemReportingNoticeShown: false })
    await problemNotice(page).waitFor()
    await page.evaluate(() => window.fakeHost.holdSettings())
    await problemNotice(page).getByRole('button', { name: '查看' }).click()
    await settings(page).getByText('正在读取', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    await page.evaluate(() => window.fakeHost.release())
    await problemNotice(page).getByRole('button', { name: '查看' }).waitFor()
    assert.deepEqual(await called(page, 'updateSettings'), [])
  })

  check('the Mac settings command can reach the local privacy switches without device data', async (page) => {
    await openHost(page, { signedOut: true, platform: 'macos', domains: ['settings'], failedDomains: ['deviceData'], privacy: { sendErrorReports: false }, problemReportingNoticeShown: false })
    await page.evaluate(() => window.fakeHost.emit('window', { type: 'page-requested', page: 'settings' }))
    const dialog = settings(page)
    await dialog.getByRole('button', { name: '数据隐私', exact: true }).click()
    await dialog.getByRole('switch', { name: '自动发送错误报告', checked: false }).waitFor()
    await dialog.getByRole('switch', { name: '匿名使用统计', checked: true }).waitFor()
    await dialog.getByPlaceholder('搜索设置').fill('隐私政策')
    await dialog.getByPlaceholder('搜索设置').press('Enter')
    await dialog.locator('.xm-setting-hit').filter({ hasText: '隐私政策' }).waitFor()
    for (const name of ['openLink', 'updateSettings', 'getStorageUsage', 'listBackups']) assert.deepEqual(await called(page, name), [])
  })

  check('an inactive privacy link never counts as showing the reporting notice', async (page) => {
    await hurryNotices(page, async () => {
      await openHost(page, { problemReportingNoticeShown: false })
      await openAccountMenu(page)
      await page.getByTitle('切换账号').click()
      await page.getByRole('menuitem', { name: '添加账号' }).click()
      await page.getByRole('button', { name: '返回 示例' }).waitFor()
      await page.waitForTimeout(1800)
      assert.deepEqual(await called(page, 'updateSettings'), [])
      await page.getByRole('button', { name: '返回 示例' }).click()
      await problemNotice(page).getByRole('button', { name: '查看' }).waitFor()
      await problemNotice(page).waitFor({ state: 'detached' })
      assert.deepEqual(await called(page, 'updateSettings'), [[{ problemReportingNoticeShown: true }]])
    })
  })

  for (const [entry, role, name] of [
    ['adding an account', 'menuitem', '添加账号'],
    ['signing in to an expired saved account', 'menuitemradio', /old/],
  ]) {
    check(`problem reporting offers privacy settings only after returning from ${entry}`, async (page) => {
      await openHost(page, { problemReportingNoticeShown: false })
      const notice = problemNotice(page)
      const view = notice.getByRole('button', { name: '查看' })
      await view.waitFor()
      await openAccountMenu(page)
      await page.getByTitle('切换账号').click()
      await page.getByRole(role, { name }).click()

      const back = page.getByRole('button', { name: '返回 示例' })
      await back.waitFor()
      await notice.waitFor()
      assert.equal(await view.count(), 0)
      assert.equal(await notice.getByRole('status').innerText(), reportingBrief + '，可在设置中关闭')
      await notice.click()
      await back.click()
      await page.locator('.composer').waitFor()
      assert.equal(await settings(page).count(), 0)
      assert.deepEqual(await called(page, 'updateSettings'), [])

      await view.click()
      await settings(page).getByText(reportingExplanation).waitFor()
      assert.deepEqual(await called(page, 'updateSettings'), [[{ problemReportingNoticeShown: true }]])
    })
  }

  check('problem reporting waits for readable preferences and never restores a disabled switch', async (page) => {
    await openHost(page, { problemReportingNoticeShown: false, unavailable: ['shareUsageStatistics'] })
    const notify = (settings, shown = false) => page.evaluate(async ({ settings, shown }) => {
      const result = await window.xingmangUi.domains.forSession(null).settings.getSettings()
      window.fakeHost.emit('settings', {
        type: 'settings-changed',
        snapshot: { ...result.data, settings: { ...result.data.settings, ...settings }, unavailable: [], problemReportingNoticeShown: shown },
      })
    }, { settings, shown })
    const notice = problemNotice(page)
    assert.equal(await notice.count(), 0)
    await notify({})
    await notice.waitFor()
    await notify({ shareUsageStatistics: false })
    await notice.waitFor({ state: 'detached' })
    await notify({})
    await notice.waitFor()
    await notify({ sendErrorReports: false })
    await notice.waitFor({ state: 'detached' })
    await notify({}, true)
    assert.equal(await notice.count(), 0)
    assert.deepEqual(await called(page, 'updateSettings'), [])
  })

  check('problem reporting can be dismissed after a failed save without changing privacy choices', async (page) => {
    await openHost(page, { problemReportingNoticeShown: false, saveFails: true })
    const notice = problemNotice(page)
    await notice.getByRole('button', { name: '查看' }).click()
    await settings(page).getByText(reportingExplanation).waitFor()
    await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await settings(page).waitFor({ state: 'detached' })
    assert.equal(await notice.count(), 0)
    await page.evaluate(async () => {
      const result = await window.xingmangUi.domains.forSession(null).settings.getSettings()
      window.fakeHost.emit('settings', { type: 'settings-changed', snapshot: result.data })
    })
    assert.equal(await notice.count(), 0)
    assert.deepEqual(await called(page, 'updateSettings'), [[{ problemReportingNoticeShown: true }]])
    await openHost(page, { problemReportingNoticeShown: false })
    await problemNotice(page).waitFor()
  })

  check('problem reporting counts only the time it is really on screen', (page) => hurryNotices(page, async () => {
    await openHost(page, { problemReportingNoticeShown: false })
    await openAccountMenu(page)
    const reminder = page.locator('.xm-problem-notice')
    await reminder.waitFor({ state: 'attached' })
    // 菜单开着时它收起来了，等多久都不算说过。
    await page.waitForTimeout(1800)
    assert.equal(await reminder.isVisible(), false)
    assert.deepEqual(await called(page, 'updateSettings'), [])
    await page.keyboard.press('Escape')
    await problemNotice(page).waitFor()
    await reminder.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'updateSettings'), [[{ problemReportingNoticeShown: true }]])
  }))

  check('problem reporting keeps old opt-outs and responds to either privacy switch', async (page) => {
    await openSettings(page, { problemReportingNoticeShown: false, privacy: { sendErrorReports: false } }, '数据隐私')
    const privacy = settings(page)
    await privacy.getByText('仅开启了匿名使用统计').waitFor()
    await privacy.getByText(reportingExplanation).waitFor()
    assert.equal(await problemNotice(page).count(), 0)
    const errors = privacy.getByRole('switch', { name: '自动发送错误报告' })
    const usage = privacy.getByRole('switch', { name: '匿名使用统计' })
    assert.equal(await errors.getAttribute('aria-checked'), 'false')
    await errors.click()
    await privacy.getByText('两项均已开启', { exact: true }).waitFor()
    // 弹窗还在时说明隐藏着，不能把“看不见”当作已经移除。
    const reminder = page.locator('.xm-problem-notice')
    await reminder.waitFor({ state: 'attached' })
    assert.equal(await reminder.isVisible(), false)
    await usage.click()
    await privacy.getByText('仅开启了自动发送错误报告').waitFor()
    await privacy.getByRole('button', { name: '关闭', exact: true }).click()
    await page.waitForFunction(() => !window.fakeHost.settings().shareUsageStatistics)
    await reminder.waitFor({ state: 'detached' })
    assert.equal(await problemNotice(page).count(), 0)
    assert.deepEqual(await called(page, 'updateSettings'), [[{ sendErrorReports: true }], [{ shareUsageStatistics: false }]])
  })

  const privacyState = /^(两项均已开启|两项均已关闭|仅开启了自动发送错误报告|仅开启了匿名使用统计)$/

  async function reopenPrivacy(page) {
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: '设置' }).click()
    await settings(page).getByRole('button', { name: '数据隐私', exact: true }).click()
  }

  for (const [key, label] of [['sendErrorReports', '自动发送错误报告'], ['shareUsageStatistics', '匿名使用统计']]) {
    check(`privacy save keeps ${key} unconfirmed until the write finishes, even after reopening`, async (page) => {
      await openSettings(page, { held: 'updateSettings' }, '数据隐私')
      const privacy = settings(page)
      const toggle = privacy.getByRole('switch', { name: label })
      await toggle.click()
      assert.equal(await toggle.getAttribute('aria-checked'), 'true')
      assert.equal(await toggle.isDisabled(), true)
      assert.equal(await privacy.getByText(privacyState).count(), 0)
      await privacy.getByText('正在保存隐私设置').waitFor()
      await privacy.getByRole('button', { name: '关闭', exact: true }).click()
      await reopenPrivacy(page)
      await privacy.getByText('正在保存隐私设置').waitFor()
      assert.equal(await toggle.isDisabled(), true)
      await toggle.evaluate((button) => button.click())
      assert.deepEqual(await called(page, 'updateSettings'), [[{ [key]: false }]])
      await page.evaluate(() => window.fakeHost.release())
      await privacy.getByText(key === 'sendErrorReports' ? '仅开启了匿名使用统计' : '仅开启了自动发送错误报告').waitFor()
      assert.equal(await toggle.getAttribute('aria-checked'), 'false')
      assert.equal(await toggle.isEnabled(), true)
    })

    check(`privacy save warns if ${key} fails after the settings have closed`, async (page) => {
      await openSettings(page, { held: 'updateSettings', saveFails: true }, '数据隐私')
      const privacy = settings(page)
      const toggle = privacy.getByRole('switch', { name: label })
      await toggle.click()
      await privacy.getByRole('button', { name: '关闭', exact: true }).click()
      await privacy.waitFor({ state: 'detached' })
      await page.evaluate(() => window.fakeHost.release())
      await page.getByRole('status').getByText(`“${label}”未能保存`).waitFor()
      await reopenPrivacy(page)
      await privacy.getByText('两项均已开启', { exact: true }).waitFor()
      assert.equal(await toggle.getAttribute('aria-checked'), 'true')
      assert.equal(await toggle.isEnabled(), true)
      assert.equal(await privacy.getByText(/^(仅开启了|两项均已关闭)/).count(), 0)
    })

    check(`privacy save hides unreadable ${key} and explains the pause`, async (page) => {
      await openSettings(page, { unavailable: [key], privacy: { [key]: false } }, '数据隐私')
      const privacy = settings(page)
      await privacy.getByText('隐私', { exact: true }).waitFor()
      assert.equal(await privacy.getByRole('switch', { name: label }).count(), 0)
      assert.equal(await privacy.getByText(privacyState).count(), 0)
      await privacy.getByText('设置恢复前不会发送问题编号和检查结果。').waitFor()
    })
  }

  check('privacy save ignores a late reply after the other switch has already changed', async (page) => {
    await openSettings(page, { delayReportReply: true }, '数据隐私')
    const privacy = settings(page)
    const errors = privacy.getByRole('switch', { name: '自动发送错误报告' })
    const usage = privacy.getByRole('switch', { name: '匿名使用统计' })
    await errors.click()
    await page.waitForFunction(() => !window.fakeHost.settings().sendErrorReports)
    await usage.click()
    await page.waitForFunction(() => !window.fakeHost.settings().shareUsageStatistics)
    assert.equal(await privacy.getByText('正在保存隐私设置').count(), 1)
    await page.evaluate(() => window.fakeHost.release())
    await privacy.getByText('两项均已关闭').waitFor()
    for (const toggle of [errors, usage]) {
      assert.equal(await toggle.getAttribute('aria-checked'), 'false')
      assert.equal(await toggle.isEnabled(), true)
    }
    assert.deepEqual(await called(page, 'updateSettings'), [[{ sendErrorReports: false }], [{ shareUsageStatistics: false }]])
  })

  check('privacy save keeps a specific warning when the host cannot confirm the write', async (page) => {
    const warning = '“自动发送错误报告”未能确认保存，请重新检查'
    await openSettings(page, { saveFails: true, saveFailureMessage: warning }, '数据隐私')
    const errors = settings(page).getByRole('switch', { name: '自动发送错误报告' })
    await errors.click()
    await page.locator('.xm-toast').waitFor()
    assert.equal(await page.locator('.xm-toast').innerText(), warning)
    await settings(page).getByText('两项均已开启', { exact: true }).waitFor()
    assert.equal(await errors.getAttribute('aria-checked'), 'true')
  })

  check('a sign-in problem copies its short code and offers a manual fallback', async (page) => {
    await openHost(page, { signedOut: true, loginProblem: true })
    await page.evaluate(() => {
      window.copiedCodes = []
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (text) => {
          window.copiedCodes.push(text)
          if (window.copiedCodes.length === 1) throw new Error('clipboard unavailable')
        },
      } })
    })
    await page.locator('.login-submit').click()
    const copy = page.getByRole('button', { name: '复制问题编号' })
    await copy.click()
    await page.getByText('复制失败，请手动复制').waitFor()
    assert.equal(await copy.innerText(), 'P05-app-net')
    await copy.press('Enter')
    await page.getByText('已复制', { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.copiedCodes), ['P05-app-net', 'P05-app-net'])
    assert.equal((await called(page, 'login')).length, 1)
  })

  function accessEntries() {
    return Array.from({ length: 12 }, (_, index) => ({
      entryId: String(index + 1), name: ['工作', '旧设备'][index] ?? `项目 ${index}`,
      tail: index === 1 ? 'aB83' : String(1000 + index), status: index === 1 ? 'disabled' : 'enabled',
      createdAt: new Date(Date.UTC(2026, 11, index + 1)).toISOString(), expiresAt: null,
      remainingAmount: null, usedAmount: 1.25, unlimited: true,
      usage: { consumers: index === 0 ? ['Codex', '画图技能'] : [], automatic: index === 0 || index === 11 },
    }))
  }

  check('API key expiry and quota checks apply to both enable controls and still allow quota edits', async (page) => {
    const entries = accessEntries().slice(0, 4).map((item, index) => ({
      ...item, name: ['已过期', '过期后停用', '额度为零', '超出限额'][index], status: index === 0 ? 'expired' : 'disabled',
      expiresAt: index === 1 ? '2001-01-01T00:00:00Z' : null, remainingAmount: [5, 5, 0, -1][index], unlimited: false,
    }))
    await openSettings(page, { accessEntries: entries }, 'API Key')
    const panel = settings(page)
    await panel.getByRole('button', { name: /停用和过期的/ }).click()
    assert.equal(await panel.getByRole('button', { name: /^启用 / }).count(), 0)
    assert.equal(await panel.getByText('已到期', { exact: true }).count(), 2)
    for (const { name } of entries) {
      await panel.getByRole('button', { name: `更多 ${name}` }).click()
      await page.getByRole('menuitem', { name: '改额度' }).waitFor()
      assert.equal(await page.getByRole('menuitem', { name: '启用' }).count(), 0)
      await page.keyboard.press('Escape')
    }
    await panel.getByRole('button', { name: /先改额度/ }).last().click()
    const dialog = page.getByRole('dialog', { name: '改额度' })
    await dialog.getByRole('textbox', { name: '新的剩余额度（美元）' }).fill('3')
    await dialog.getByRole('button', { name: '保存' }).click()
    await panel.getByRole('button', { name: '启用 超出限额' }).click()
    await panel.getByRole('button', { name: '超出限额 的接入信息' }).waitFor()
    assert.deepEqual(await called(page, 'enableAccess'), [[{ entryId: '4' }]])
  })

  check('API key disable survives an offline refresh and an older list, and retry only reads', async (page) => {
    const entries = accessEntries()
    entries[0].name = 'xingmang-chat-team'
    entries[0].usage.consumers = ['首页对话（GPT 模型）']
    await openSettings(page, { accessEntries: entries, canDisable: true, offlineAfterDisable: true }, 'API Key')
    const panel = settings(page)
    const search = panel.getByRole('textbox', { name: '搜索名称或尾号' })
    await search.fill('chat-team')
    await page.evaluate(() => window.fakeHost.holdAccessRefresh())
    await panel.getByRole('button', { name: '更多 xingmang-chat-team' }).click()
    await page.getByRole('menuitem', { name: '停用' }).click()
    const dialog = page.getByRole('dialog', { name: '停用密钥' })
    await readTheQuestion(page)
    await dialog.getByRole('button', { name: '确认停用' }).click()
    await dialog.waitFor({ state: 'detached' })
    const available = panel.getByRole('button', { name: 'xingmang-chat-team 的接入信息' })
    assert.equal(await available.count(), 0)
    await panel.getByRole('button', { name: /停用和过期的.*匹配 1 把/ }).waitFor()
    await panel.getByRole('button', { name: '启用 xingmang-chat-team' }).waitFor()
    await panel.getByRole('alert').filter({ hasText: '暂时无法读取列表' }).waitFor()
    await page.evaluate(() => { window.fakeHost.release(); window.fakeHost.networkBack() })
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await available.count(), 0)
    const retry = panel.getByRole('button', { name: '重新读取' })
    const reads = (await called(page, 'listAccess')).length
    await retry.click()
    await retry.waitFor({ state: 'detached' })
    assert.equal((await called(page, 'listAccess')).length, reads + 1)
    assert.equal(await search.inputValue(), 'chat-team')
    assert.equal(await available.count(), 0)
    await panel.getByRole('button', { name: '启用 xingmang-chat-team' }).click()
    await available.waitFor()
    assert.equal(await dialog.count(), 0)
    assert.deepEqual(await called(page, 'disableAccess'), [[{ entryId: '1', sessionRevision: 1 }]])
  })

  check('API key confirmation stays closed after an external stop and later reactivation', async (page) => {
    const entries = accessEntries()
    await openSettings(page, { accessEntries: entries, canDisable: true }, 'API Key')
    const panel = settings(page)
    await panel.getByRole('button', { name: '更多 工作' }).click()
    await page.getByRole('menuitem', { name: '停用' }).click()
    const dialog = page.getByRole('dialog', { name: '停用密钥' })
    await dialog.waitFor()
    entries[0].status = 'disabled'
    await page.evaluate((list) => window.fakeHost.setEntries(list), entries)
    await dialog.waitFor({ state: 'detached' })
    await panel.getByRole('button', { name: /停用和过期的/ }).click()
    await panel.getByRole('button', { name: '启用 工作' }).click()
    await panel.getByRole('button', { name: '工作 的接入信息', includeHidden: true }).waitFor()
    assert.equal(await dialog.count(), 0)
    assert.deepEqual(await called(page, 'disableAccess'), [])
  })

  check('API key disable for a former session cannot stop the same entry number in a new session', async (page) => {
    const entries = accessEntries()
    await openSettings(page, { accessEntries: entries, canDisable: true, held: 'disableAccess' }, 'API Key')
    const panel = settings(page)
    await panel.getByRole('button', { name: '更多 工作' }).click()
    await page.getByRole('menuitem', { name: '停用' }).click()
    const dialog = page.getByRole('dialog', { name: '停用密钥' })
    await readTheQuestion(page)
    await dialog.getByRole('button', { name: '确认停用' }).click()
    await dialog.getByRole('button', { name: '正在停用' }).waitFor()
    entries[0].name = '另一把'
    await page.evaluate((list) => window.fakeHost.setEntries(list, 2), entries)
    const available = panel.getByRole('button', { name: '另一把 的接入信息' })
    await available.waitFor()
    const reads = (await called(page, 'listAccess')).length
    await page.evaluate(() => window.fakeHost.release())
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await available.count(), 1)
    assert.equal((await called(page, 'listAccess')).length, reads)
    assert.equal(await dialog.count(), 0)
  })

  check('API key search reaches hidden entries without overwriting saved groups or the five-row preview', async (page) => {
    await openSettings(page, { accessEntries: accessEntries(), incomplete: true }, 'API Key')
    await page.setViewportSize({ width: 960, height: 560 })
    const panel = settings(page)
    const group = (name) => panel.getByRole('button', { name })
    const search = panel.getByRole('textbox', { name: '搜索名称或尾号' })
    await search.waitFor()
    await panel.getByText('星芒自动创建，可能是另一台电脑在用').waitFor()
    await panel.getByText('仅显示前 12 个').waitFor()
    await group(/停用和过期的.*已读取 1 把/).waitFor()
    assert.equal(await panel.locator('.settings-key').count(), 6)
    assert.equal(await panel.getByText('项目 2', { exact: true }).count(), 0)
    await group(/这台电脑在用的/).click()
    await search.fill('ab83')
    await group('启用 旧设备').waitFor()
    await search.fill('项目 2')
    await panel.getByText('项目 2', { exact: true }).waitFor()
    await search.fill('工作')
    await panel.getByText('用于 Codex、画图技能').waitFor()
    await group('清空').click()
    await group('显示全部').waitFor()
    assert.equal(await panel.locator('.settings-key').count(), 5)
    await group('显示全部').click()
    assert.equal(await panel.locator('.settings-key').count(), 10)
    assert.ok(await panel.locator('.settings-page').evaluate((body) => body.scrollWidth <= body.clientWidth + 1))
    await group('外观设置').click()
    await panel.getByRole('button', { name: 'API Key', exact: true }).click()
    await search.waitFor()
    assert.equal(await group(/这台电脑在用的/).getAttribute('aria-expanded'), 'false')
    assert.deepEqual(await called(page, 'saveGroups'), [[{ local: false, other: true, stopped: false }]])
    assert.deepEqual(await called(page, 'disableAccess'), [])
  })

  check('API key disable identifies all affected tools and only submits once after confirmation', async (page) => {
    await openSettings(page, { accessEntries: accessEntries(), canDisable: true, held: 'disableAccess' }, 'API Key')
    const panel = settings(page)
    const dialog = page.getByRole('dialog', { name: '停用密钥' })
    async function requestDisable() {
      await panel.getByRole('button', { name: '更多 工作' }).click()
      await page.getByRole('menuitem', { name: '停用' }).click()
      await dialog.getByText(/Codex、画图技能/).waitFor()
    }
    await requestDisable()
    await dialog.getByRole('button', { name: '取消' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'disableAccess'), [])
    await requestDisable()
    await readTheQuestion(page)
    await dialog.getByRole('button', { name: '确认停用' }).click()
    await dialog.getByRole('button', { name: '正在停用' }).waitFor()
    await page.keyboard.press('Enter')
    await page.evaluate(() => window.fakeHost.release())
    await dialog.waitFor({ state: 'detached' })
    await panel.getByRole('button', { name: /停用和过期的.*2 把/ }).click()
    await panel.getByRole('button', { name: '启用 工作' }).waitFor()
    assert.deepEqual(await called(page, 'disableAccess'), [[{ entryId: '1', sessionRevision: 1 }]])
    assert.deepEqual(await called(page, 'enableAccess'), [])
    assert.deepEqual(await called(page, 'removeAccess'), [])
  })

  check('a failed folder read stops loading and retries just the folder', async (page) => {
    await openSettings(page, { domains: ['deviceData', 'settings', 'storage'], folderReadFails: true }, '数据隐私')
    const view = settings(page)
    await view.getByText('暂时读不到素材目录').waitFor()
    assert.equal(await view.getByText('正在读取', { exact: true }).count(), 0)
    await page.evaluate(() => window.fakeHost.networkBack())
    await view.getByRole('button', { name: '重试', exact: true }).click()
    await view.getByRole('button', { name: '打开素材文件夹' }).waitFor()
    assert.equal(await view.getByText('暂时读不到素材目录').count(), 0)
    assert.equal((await called(page, 'chooseStorage')).length, 0)
  })

  check('a newer folder event clears an earlier read failure without a retry', async (page) => {
    await openSettings(page, { domains: ['deviceData', 'settings', 'storage'], folderReadFails: true }, '数据隐私')
    await settings(page).getByText('暂时读不到素材目录').waitFor()
    await page.evaluate(() => window.fakeHost.setFolder({ state: 'ready' }))
    await settings(page).getByRole('button', { name: '打开素材文件夹' }).waitFor()
    assert.equal(await settings(page).getByText('暂时读不到素材目录').count(), 0)
  })

  check('duplicate copies in the media folder are only removed after the customer agreed', async (page) => {
    await openSettings(page, { domains: ['deviceData', 'settings', 'storage'] }, '数据隐私')
    const clean = settings(page).getByRole('button', { name: '清理重复的旧副本' })
    await clean.click()
    const dialog = page.getByRole('dialog', { name: '清理重复的旧副本' })
    await dialog.getByText('约 97 MB，删除后无法恢复').waitFor()
    await dialog.getByRole('button', { name: '取消' }).click()
    await clean.click()
    await dialog.getByRole('button', { name: '清理', exact: true }).click()
    await settings(page).getByText('已清理，释放 97 MB').waitFor()
    assert.equal(await clean.count(), 0)
  })

  const deviceFile = { token: 'preview-a', conversations: 2, settings: ['大字模式'], excluded: ['匿名使用统计', '作品', '附件'] }

  check('device transfer exports only checked data through the native picker and protects the pending write', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openSettings(page, { transfer: {}, held: 'exportTransfer' }, '数据隐私')
    await settings(page).getByRole('button', { name: '导出', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '导出', exact: true })
    const conversations = dialog.getByRole('checkbox', { name: '对话记录' })
    const save = dialog.getByRole('button', { name: '选择位置并导出' })
    assert.equal(await conversations.getAttribute('aria-checked'), 'false')
    await dialog.getByRole('checkbox', { name: '设置' }).click()
    assert.equal(await save.isDisabled(), true)
    await conversations.press('Space')
    await dialog.getByText(/不含附件、账号密码或密钥/).waitFor()
    await dialog.getByText(/请妥善保管/).waitFor()
    await save.dblclick()
    await dialog.getByText('正在导出', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await dialog.isVisible(), true)
    assert.equal(await dialog.getByRole('progressbar').count(), 0)
    assert.equal(await dialog.getByRole('button', { name: '关闭' }).count(), 0)
    assert.deepEqual(await called(page, 'exportTransfer'), [[{ settings: false, conversations: true }]])
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText(/已导出2 段对话/).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '打开文件夹' }).count(), 0)
    await dialog.getByRole('button', { name: '完成' }).click()
    await settings(page).getByRole('button', { name: '导出', exact: true }).click()
    assert.equal(await conversations.getAttribute('aria-checked'), 'false')
  })

  check('device transfer resets consent on replacement, refreshes settings and reopens a read-only copy', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    const files = [{ ...deviceFile, conversations: 0 }, { ...deviceFile, token: 'preview-b' }]
    await openSettings(page, { transfer: { files }, held: 'importTransfer' }, '数据隐私')
    await settings(page).getByRole('button', { name: '导入', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '导入', exact: true })
    const submit = dialog.getByRole('button', { name: '导入', exact: true })
    const keep = dialog.getByRole('radio', { name: '保留本机' })
    assert.doesNotMatch(await dialog.innerText(), /拖入|文件夹/)
    await dialog.getByRole('button', { name: /选择迁移文件/ }).press('Enter')
    await dialog.getByText('大字模式').waitFor()
    await dialog.getByText('匿名使用统计、作品、附件').waitFor()
    assert.equal(await keep.getAttribute('aria-checked'), 'true')
    assert.equal(await submit.isDisabled(), true)
    await dialog.getByRole('radio', { name: '使用导入的' }).click()
    assert.equal(await submit.isEnabled(), true)
    await dialog.getByRole('button', { name: '更换' }).click()
    await dialog.getByText('2 段对话').waitFor()
    await dialog.getByText(/不覆盖本机对话/).waitFor()
    assert.equal(await keep.getAttribute('aria-checked'), 'true')
    assert.doesNotMatch(await dialog.innerText(), /preview-a|preview-b/)
    assert.deepEqual(await called(page, 'cancelTransfer'), [[{ token: 'preview-a' }]])
    assert.equal(await dialog.locator('.settings-sub-body').evaluate((element) => element.scrollWidth <= element.clientWidth), true)
    assert.equal(await submit.evaluate((button) => {
      const rect = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    }), true)
    const reads = (await called(page, 'getSettings')).length
    await submit.dblclick()
    await dialog.getByText('正在导入', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await dialog.isVisible(), true)
    assert.equal(await dialog.getByRole('progressbar').count(), 0)
    assert.deepEqual(await called(page, 'importTransfer'), [[{ token: 'preview-b', replaceSettings: false }]])
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText(/新增 1 段对话，跳过 1 段重复对话/).waitFor()
    assert.ok((await called(page, 'getSettings')).length > reads)
    await dialog.getByRole('button', { name: '查看对话' }).click()
    const list = page.getByRole('dialog', { name: '导入的对话' })
    const copy = list.getByRole('button', { name: '查看对话 昨天的笔记' })
    await copy.press('Enter')
    const detail = page.getByRole('dialog', { name: '对话正文' })
    await detail.getByText(/只读副本/).waitFor()
    await detail.getByText('<a>只读文字</a> 第二行').waitFor()
    await page.keyboard.press('Tab')
    assert.equal(await detail.getByRole('region', { name: '只读对话内容' }).evaluate((element) => element === document.activeElement), true)
    assert.equal(await detail.locator('a, img, textarea, input').count(), 0)
    assert.deepEqual(await called(page, 'readTransferred'), [[{ id: 'copy-a' }]])
    await page.keyboard.press('Escape')
    await copy.waitFor()
    await page.keyboard.press('Escape')
    await settings(page).getByRole('button', { name: '查看导入的对话' }).click()
    await copy.waitFor()
    assert.deepEqual(await called(page, 'listTransferred'), [[], []])
  })

  check('device transfer drops late previews after closing or switching accounts', async (page) => {
    const files = [deviceFile, { ...deviceFile, token: 'preview-b' }]
    await openSettings(page, { transfer: { files }, held: 'chooseTransfer' }, '数据隐私')
    const start = settings(page).getByRole('button', { name: '导入', exact: true })
    const dialog = page.getByRole('dialog', { name: '导入', exact: true })
    for (const changeAccount of [false, true]) {
      await start.click()
      await dialog.getByRole('button', { name: /选择迁移文件/ }).dblclick()
      await dialog.getByText('正在读取', { exact: true }).waitFor()
      if (changeAccount) {
        await page.evaluate(() => window.fakeHost.emit('account', {
          type: 'session-changed', sessionRevision: 2,
          session: { authenticated: true, sessionRevision: 2, account: { userId: 8, username: 'lin', displayName: '小林', group: null }, capabilities: window.fakeHost.capabilities },
        }))
      } else {
        await page.keyboard.press('Escape')
      }
      await dialog.waitFor({ state: 'detached' })
      await page.evaluate(() => window.fakeHost.release())
      await page.waitForFunction((n) => window.fakeHost.calls.filter(([name]) => name === 'cancelTransfer').length === n, changeAccount ? 2 : 1)
    }
    assert.deepEqual(await called(page, 'cancelTransfer'), [[{ token: 'preview-a' }], [{ token: 'preview-b' }]])
    assert.deepEqual(await called(page, 'importTransfer'), [])
  })

  check('device transfer requires another file after an expired preview', async (page) => {
    const files = [deviceFile, null, { ...deviceFile, token: 'fresh', conversations: 0 }]
    await openSettings(page, { transfer: { files, expired: true, settingsOnly: true } }, '数据隐私')
    await settings(page).getByRole('button', { name: '导入', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '导入', exact: true })
    const choose = dialog.getByRole('button', { name: /选择迁移文件/ })
    await choose.click()
    await dialog.getByRole('radio', { name: '使用导入的' }).click()
    await dialog.getByRole('button', { name: '导入', exact: true }).click()
    await dialog.getByRole('alert').filter({ hasText: '预览已过期' }).waitFor()
    assert.equal(await dialog.getByRole('radio').count(), 0)
    await choose.click()
    await dialog.getByRole('alert').waitFor({ state: 'detached' })
    await choose.waitFor()
    assert.deepEqual(await called(page, 'importTransfer'), [[{ token: 'preview-a', replaceSettings: true }]])
    await choose.click()
    await dialog.getByRole('radio', { name: '使用导入的' }).click()
    await dialog.getByRole('button', { name: '导入', exact: true }).click()
    await dialog.getByText('已替换 1 项设置。').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '查看对话' }).count(), 0)
    assert.equal(await page.locator('html').getAttribute('data-large-text'), 'true')
    assert.deepEqual((await called(page, 'importTransfer')).at(-1), [{ token: 'fresh', replaceSettings: true }])
  })

  check('storage is cleaned and a tool backup is made and restored', async (page) => {
    await openSettings(page, {}, '数据隐私')
    await settings(page).getByRole('button', { name: '清理 1.1 GB' }).click()
    await page.getByText('已清理 1.1 GB').waitFor()
    await settings(page).getByText('2.1 GB').waitFor()
    assert.equal(await settings(page).getByRole('button', { name: '导出' }).count(), 0)
    await settings(page).getByRole('button', { name: '查看备份' }).click()
    const dialog = page.getByRole('dialog', { name: '工具配置备份' })
    await dialog.getByRole('button', { name: '立即备份' }).click()
    await dialog.getByText('手动备份').waitFor()
    // 问的那个「还原」就出现在鼠标底下：双击的第二下不算，客户还没看见要还原到什么时候。
    await dialog.getByRole('button', { name: '还原 Codex 到', exact: false }).dblclick()
    await dialog.getByText('此备份使用账号 lin 的 API Key').waitFor()
    await readTheQuestion(page)
    assert.equal((await called(page, 'restoreBackup')).length, 0)
    await dialog.getByRole('button', { name: '还原', exact: true }).click()
    await page.getByText('Codex 的配置已还原').waitFor()
    assert.deepEqual(await called(page, 'restoreBackup'), [[{ backupId: 'b1', acceptOtherOwner: true }]])
  })

  for (const [problem, setup, message] of [
    ['times out', { stalledRead: 'usageAfterClean' }, '读取超时'],
    ['fails', { usageFailsAfterClean: true }, '暂时无法计算占用空间'],
  ]) {
    check(`storage cleanup hides the old amount when the next read ${problem} and retry only reads`, async (page) => {
      await openSettings(page, setup, '数据隐私')
      const storage = settings(page).locator('.settings-storage')
      const clean = storage.getByRole('button', { name: /^清理 / })
      await clean.click()
      await page.getByText('已清理 1.1 GB').waitFor()
      assert.equal(await clean.count(), 0)
      assert.doesNotMatch(await storage.innerText(), /1\.1 GB|可清理\s*0 MB/)
      const failure = storage.getByRole('alert').filter({ hasText: message })
      await failure.waitFor()
      // 清理后那次计算超时才返回 0，不能再拿它替换重试入口。
      await page.evaluate(() => {
        window.fakeHost.reconnect()
        window.fakeHost.release()
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })
      assert.equal(await failure.isVisible(), true)
      assert.equal(await clean.count(), 0)
      const reads = (await called(page, 'getStorageUsage')).length
      await storage.getByRole('button', { name: '重试' }).click()
      await storage.getByText(/^可清理\s*0 MB$/).waitFor()
      assert.equal((await called(page, 'getStorageUsage')).length, reads + 1)
      assert.equal(await clean.count(), 0)
      assert.deepEqual(await called(page, 'cleanUp'), [[]])
    })
  }

  check('a slow second click on restore still stops at the question', async (page) => {
    await openSettings(page, {}, '数据隐私')
    await settings(page).getByRole('button', { name: '查看备份' }).click()
    const dialog = page.getByRole('dialog', { name: '工具配置备份' })
    const box = await dialog.getByRole('button', { name: '还原 Codex 到', exact: false }).boundingBox()
    // 问的那一行高一些，里面的「还原」往下挪了一点：点在下半截，两下才都落在按钮上。
    const point = [box.x + box.width / 2, box.y + box.height - 6]
    // 隔得久一点，系统不当成双击，两下都报「第一下」。第二下由页面自己在问的那句画出来以后马上点：从外面点，
    // 检查机器卡一下就过了半秒，第二下算客户真点的，问的那句就关掉了。这一页大家共用，不能把它的时钟停住。
    await page.evaluate(([x, y]) => {
      window.secondClick = new Promise((resolve) => {
        addEventListener('click', () => {
          let frames = 4
          const next = () => {
            if (frames-- > 0) return requestAnimationFrame(next)
            const target = document.elementFromPoint(x, y)?.closest('button')
            target?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
            resolve(target?.textContent)
          }
          next()
        }, { capture: true, once: true })
      })
    }, point)
    await page.mouse.click(...point)
    assert.equal(await page.evaluate(() => window.secondClick), '还原')
    await dialog.getByText('此备份使用账号 lin 的 API Key').waitFor()
    await readTheQuestion(page)
    assert.equal(await dialog.getByText('此备份使用账号 lin 的 API Key').count(), 1)
    assert.equal((await called(page, 'restoreBackup')).length, 0)
  })

  check('storage usage and backups can be retried independently without cleaning or restoring', async (page) => {
    await openSettings(page, { usageFails: true, backupsFail: true }, '数据隐私')
    const view = settings(page)
    await view.getByText('暂时无法计算占用空间').waitFor()
    await view.getByText('暂时无法读取备份').waitFor()
    assert.equal(await view.getByRole('button', { name: '重试', exact: true }).count(), 2)
    await page.evaluate(() => window.fakeHost.reconnect())
    await view.locator('.settings-storage').getByRole('button', { name: '重试' }).click()
    await view.getByRole('button', { name: '清理 1.1 GB', exact: true }).waitFor()
    assert.equal(await view.locator('.settings-storage-legend').getByText(/^可清理\s*1\.1 GB$/).count(), 1)
    assert.equal(await view.getByText('暂时无法读取备份').count(), 1)
    await view.getByRole('button', { name: '重试', exact: true }).click()
    await view.getByText('最近备份', { exact: false }).waitFor()
    assert.equal(await view.getByRole('button', { name: '重试', exact: true }).count(), 0)
    for (const action of ['cleanUp', 'createBackup', 'restoreBackup']) assert.deepEqual(await called(page, action), [])
  })

  check('a failed saved account list can be retried without switching accounts', async (page) => {
    await openHost(page, { accountsFail: true })
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    const failure = page.getByRole('alert').filter({ hasText: '已保存的账号暂时打不开' })
    await failure.waitFor()
    assert.equal(await failure.getByRole('button', { name: '重试' }).count(), 1)
    await page.evaluate(() => window.fakeHost.reconnect())
    await failure.getByRole('button', { name: '重试' }).click()
    await page.getByRole('button', { name: '移除账号 小林' }).waitFor()
    assert.equal(await failure.count(), 0)
    assert.deepEqual(await called(page, 'switchAccount'), [])
  })

  check('removing a saved account asks which one first, and a double click removes nothing', async (page) => {
    await openSettings(page)
    await page.keyboard.press('Escape')
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    const remove = page.getByRole('button', { name: '移除账号 小林' })
    await remove.dblclick()
    const ask = page.getByRole('alertdialog', { name: '移除账号' })
    await ask.getByText('移除账号“小林”？').waitFor()
    await readTheQuestion(page)
    assert.equal((await called(page, 'removeAccount')).length, 0)
    await ask.getByRole('button', { name: '取消' }).click()
    await remove.click()
    await readTheQuestion(page)
    await ask.getByRole('button', { name: '移除', exact: true }).dblclick()
    await remove.waitFor({ state: 'detached' })
    await page.getByRole('menuitemradio', { name: /old/ }).waitFor()
    await ask.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'removeAccount'), [[{ savedAccountId: 's8' }]])
  })

  check('a double click opens a dialog or a menu and leaves it open, and one click outside still closes it', async (page) => {
    await openSettings(page)
    await page.keyboard.press('Escape')
    const search = page.getByRole('dialog', { name: '搜索' })
    await page.getByRole('button', { name: '搜索' }).first().dblclick()
    await page.waitForTimeout(300)
    assert.equal(await search.count(), 1)
    await page.mouse.click(5, 300)
    await search.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '示例', exact: false }).first().dblclick()
    await page.waitForTimeout(300)
    await page.getByTitle('切换账号').waitFor()
    await page.mouse.click(700, 60)
    await page.getByTitle('切换账号').waitFor({ state: 'detached' })
  })

  check('the works folder is moved from the settings and says when it is only checking', async (page) => {
    await openSettings(page, { domains: ['deviceData', 'settings', 'storage'] }, '数据隐私')
    await settings(page).getByText('C 盘 · 个人文件夹 · 星芒AI素材').waitFor()
    // 用量明细还没接进来，不能给一个点了没反应的按钮。
    await settings(page).getByText('1 件作品结果待核对').waitFor()
    assert.equal(await settings(page).getByRole('button', { name: '查看用量' }).count(), 0)
    await settings(page).getByRole('button', { name: '更换素材文件夹' }).click()
    const dialog = page.getByRole('dialog', { name: '选择素材文件夹' })
    const current = dialog.getByRole('radio', { name: /C 盘/ })
    await current.waitFor()
    assert.equal(await current.isChecked(), true)
    const change = dialog.getByRole('button', { name: '更换', exact: true })
    assert.equal(await change.isEnabled(), false)
    await page.evaluate(() => window.fakeHost.setFolder({ waitingWorks: 1 }))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    assert.equal(await dialog.getByRole('radio').count(), 2)
    assert.equal(await current.isChecked(), true)
    await dialog.getByRole('radio', { name: /D 盘/ }).click()
    assert.equal(await change.isEnabled(), true)
    await current.click()
    assert.equal(await change.isEnabled(), false)
    await dialog.getByRole('radio', { name: /D 盘/ }).click()
    await dialog.getByRole('button', { name: '更换', exact: true }).click()
    await settings(page).getByText('已复制 3/12 个文件').waitFor()
    assert.equal((await called(page, 'chooseStorage'))[0][0].placeId, 'place-d')
    await page.evaluate(() => window.fakeHost.setFolder({ progress: { files: 12, totalFiles: 12, bytes: 100, totalBytes: 100 } }))
    await settings(page).getByText('文件已复制，正在核对').waitFor()
  })

  check('a newer folder can still be pointed at when an earlier one was found', async (page) => {
    await openSettings(page, { domains: ['deviceData', 'settings', 'storage'] }, '数据隐私')
    await page.evaluate(() => window.fakeHost.setFolder({ state: 'missing', displayLocation: null, earlierFolder: { foundId: 'found-1', displayLocation: 'D 盘 · 星芒AI素材', works: 36 } }))
    await settings(page).getByRole('button', { name: '选择其他位置' }).click()
    await page.getByRole('dialog', { name: '选择素材文件夹' }).getByRole('button', { name: '找回原文件夹' }).click({ timeout: 5000 })
    assert.equal((await called(page, 'findStorage')).length, 1)
  })

  check('a settings page without the works folder ready leaves it out', async (page) => {
    await openSettings(page, {}, '数据隐私')
    await settings(page).getByRole('button', { name: '清理 1.1 GB' }).waitFor()
    assert.equal(await settings(page).getByText('素材文件夹').count(), 0)
  })

  check('account changes clear the current toast and reject a late response from the old account', async (page) => {
    await openHost(page)
    await page.evaluate(() => {
      const failed = (customerMessage) => ({ ok: false, error: { code: 'UNAVAILABLE', customerMessage } })
      window.xingmangUi.window.setThemeChoice = async ({ choice }) => {
        if (choice === 'dark') return failed('第一次外观未保存')
        return new Promise((resolve) => { window.finishTheme = () => resolve(failed('第二次外观未保存')) })
      }
    })
    await openAccountMenu(page)
    await page.getByRole('radio', { name: '深色' }).click()
    const toast = page.locator('.xm-toast')
    await toast.getByText('第一次外观未保存').waitFor()
    await page.getByRole('radio', { name: '浅色' }).click()
    await page.evaluate(async () => {
      const { data } = await window.xingmangUi.account.getSession()
      window.fakeHost.emit('account', { type: 'session-changed', sessionRevision: 2, session: {
        ...data, sessionRevision: 2, account: { userId: 8, username: 'lin', displayName: '小林', group: null },
      } })
    })
    await page.getByRole('button', { name: /小林/ }).first().waitFor()
    const afterSwitch = await toast.allTextContents()
    await page.evaluate(() => window.finishTheme())
    await settle(page)
    assert.deepEqual([afterSwitch, await toast.allTextContents()], [[], []])
    await page.evaluate(() => {
      window.xingmangUi.window.setThemeChoice = async () => ({ ok: false, error: { code: 'UNAVAILABLE', customerMessage: '新账号的提示' } })
    })
    await page.locator('.xm-account-row .account').click()
    await page.getByRole('radio', { name: '深色' }).click()
    await toast.getByText('新账号的提示').waitFor()
  })

  check('a works folder toast closes the account menu before opening settings by mouse or keyboard', async (page) => {
    for (const byKeyboard of [false, true]) {
      await openHost(page, { domains: ['deviceData', 'settings', 'storage'], folder: { state: 'missing', displayLocation: null } })
      const action = page.locator('.xm-toast', { hasText: '尚未设置素材文件夹' }).getByRole('button', { name: '设置' })
      await action.waitFor()
      await openAccountMenu(page)
      const menu = page.getByRole('menu', { name: '账号', exact: true, includeHidden: true })
      await menu.waitFor()
      if (byKeyboard) await action.press('Enter')
      else await action.click()
      const dialog = settings(page)
      await dialog.getByRole('button', { name: '选择位置' }).waitFor()
      assert.equal(await menu.count(), 0)
      assert.ok(await dialog.evaluate((element) => element.contains(document.activeElement)))
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
      assert.equal(await menu.count(), 0)
    }
  })

  check('a works folder that cannot be found is said once for each account and leads to its settings', async (page) => {
    const toast = page.locator('.xm-toast', { hasText: '未找到素材文件夹' })
    const signIn = (userId, sessionRevision) => page.evaluate(([user, revision]) => window.fakeHost.emit('account', {
      type: 'session-changed', sessionRevision: revision,
      session: { authenticated: true, sessionRevision: revision, account: { userId: user, username: `user-${user}`, displayName: null, group: null }, capabilities: window.fakeHost.capabilities },
    }), [userId, sessionRevision])
    // 设置开着的时候不弹，所以先不开设置。
    await openHost(page, { domains: ['deviceData', 'settings', 'storage'], folder: { state: 'unavailable' } })
    await toast.getByRole('button', { name: '查看' }).click()
    await settings(page).getByRole('button', { name: '重新检查' }).waitFor()
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    // 后台又找了一遍、同一个人的登录续了期，都不再提。
    await page.evaluate(() => window.fakeHost.setFolder({}))
    await signIn(7, 2)
    await page.evaluate(() => window.fakeHost.setFolder({}))
    await page.waitForTimeout(200)
    assert.equal(await toast.count(), 0)
    await signIn(8, 3)
    await toast.waitFor()
  })

  check('privacy settings and search omit the bundled licenses even when the host can read them', async (page) => {
    await openSettings(page, {}, '数据隐私')
    const panel = settings(page)
    await panel.getByRole('button', { name: '查看运行日志' }).waitFor()
    assert.equal(await panel.getByText('开源许可').count(), 0)
    assert.equal(await panel.getByRole('button', { name: '查看开源许可' }).count(), 0)
    const search = panel.getByPlaceholder('搜索设置')
    await search.fill('开源许可')
    await panel.getByText('没有相关设置').waitFor()
    await search.fill('日志')
    await panel.getByRole('button', { name: '数据隐私', exact: true }).waitFor()
    await panel.getByRole('button', { name: '运行日志', exact: true }).click()
    await panel.locator('.xm-setting-hit').getByRole('button', { name: '查看运行日志' }).waitFor()
    assert.deepEqual(await called(page, 'openLogs'), [])
    assert.equal((await called(page, 'readLicenses')).length, 0)
  })

  const logDomains = ['settings', 'deviceData', 'diagnostics']

  check('privacy settings show the runtime logs and open a folder only on request', async (page) => {
    await openSettings(page, { domains: logDomains }, '数据隐私')
    const view = settings(page).getByRole('button', { name: '查看运行日志' })
    await view.click()
    assert.deepEqual(await called(page, 'openLogs'), [])
    const logs = page.getByRole('dialog', { name: '运行日志' }).locator('.logs-page')
    await logs.getByText('工具检查已完成').waitFor()
    assert.equal(await settings(page).evaluate((dialog) => dialog.inert), true)
    assert.deepEqual(await called(page, 'listLogs'), [[]])
    assert.deepEqual(await called(page, 'openLogFolder'), [])
    await logs.getByRole('button', { name: '打开文件夹' }).click()
    assert.deepEqual(await called(page, 'openLogFolder'), [[]])
    await logs.getByRole('button', { name: '返回数据隐私' }).click()
    await view.waitFor()
    await page.setViewportSize({ width: 960, height: 560 })
    await view.click()
    await logs.getByText('工具检查已完成').waitFor()
    const folder = await logs.getByRole('button', { name: '打开文件夹' }).boundingBox()
    assert.ok(folder && folder.x >= 0 && folder.y >= 0 && folder.x + folder.width <= 960 && folder.y + folder.height <= 560)
    await page.keyboard.press('Escape')
    await view.waitFor()
    assert.deepEqual(await called(page, 'listLogs'), [[], []])
    assert.deepEqual(await called(page, 'openLogFolder'), [[]])
    assert.deepEqual(await called(page, 'openLogs'), [])
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    await page.keyboard.press('F1')
    await page.locator('.help-page').waitFor()
    assert.equal(await page.locator('.logs-page').count(), 0)
  })

  check('a pending runtime log read cannot bring back logs from the previous account', async (page) => {
    await openSettings(page, { domains: logDomains, held: 'listLogs' }, '数据隐私')
    await settings(page).getByRole('button', { name: '查看运行日志' }).click()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'listLogs'))
    await page.evaluate(async () => {
      const session = (await window.xingmangUi.account.getSession()).data
      window.fakeHost.emit('account', { type: 'session-changed', sessionRevision: 2, session: {
        ...session, sessionRevision: 2, account: { userId: 8, username: 'lin', displayName: '小林', group: null },
      } })
    })
    await page.getByRole('button', { name: /小林/ }).first().waitFor()
    await page.evaluate(() => window.fakeHost.release())
    await page.keyboard.press('F1')
    await page.locator('.help-page').waitFor()
    assert.equal(await page.locator('.logs-page').count(), 0)
    assert.deepEqual(await called(page, 'listLogs'), [[]])
    assert.deepEqual(await called(page, 'openLogs'), [])
  })

  check('runtime logs retry in place, send only entry IDs and leave settings drafts intact', async (page) => {
    await openSettings(page, { domains: logDomains, logsFail: true }, '对话偏好')
    const panel = settings(page)
    const editor = page.getByRole('dialog', { name: '自定义指令' }).getByRole('textbox', { name: '自定义指令' })
    await panel.getByRole('button', { name: '编辑' }).click()
    await editor.fill('请使用短句')
    await page.keyboard.press('Escape')
    await panel.getByRole('button', { name: '数据隐私', exact: true }).click()
    await panel.getByRole('button', { name: '查看运行日志' }).click()
    const logs = page.getByRole('dialog', { name: '运行日志' })
    await logs.getByText('暂时无法读取运行日志').waitFor()
    await page.evaluate(() => window.fakeHost.reconnect())
    await logs.getByRole('button', { name: '重新读取' }).click()
    await logs.getByText('工具检查已完成').click()
    await logs.getByRole('button', { name: '复制这条日志的细节' }).click()
    await logs.getByRole('button', { name: '导出', exact: true }).click()
    assert.deepEqual(await called(page, 'listLogs'), [[], []])
    assert.deepEqual(await called(page, 'copyLog'), [[{ entryId: 'entry-1' }]])
    assert.deepEqual(await called(page, 'exportLogs'), [[{ entryIds: ['entry-1'] }]])
    assert.deepEqual(await called(page, 'openLogFolder'), [])
    assert.deepEqual(await called(page, 'openLogs'), [])
    await page.keyboard.press('Escape')
    await panel.getByRole('button', { name: '对话偏好', exact: true }).click()
    await panel.getByRole('button', { name: '编辑' }).click()
    assert.equal(await editor.inputValue(), '请使用短句')
    assert.deepEqual(await called(page, 'saveInstructions'), [])
  })

  check('backups that cannot be read are not called missing', async (page) => {
    await openSettings(page, { backupsFail: true }, '数据隐私')
    await settings(page).getByText('暂时无法读取备份').waitFor()
    assert.equal(await settings(page).getByText('尚未备份').count(), 0)
    await settings(page).getByRole('button', { name: '查看运行日志' }).click()
    await page.getByText('运行日志暂时无法查看，请重新打开星芒后再试').waitFor()
    assert.deepEqual(await called(page, 'openLogs'), [])
    assert.deepEqual(await called(page, 'listLogs'), [])
    assert.equal(await settings(page).count(), 1)
  })

  check('Mac cleanup waits for confirmation and only explains manual removal after a successful retry', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openSettings(page, { platform: 'macos', held: 'removeCliHooks', cleanupFailsOnce: true }, '版本更新')
    const action = settings(page).getByRole('button', { name: '移除星芒写入的设置' })
    await settings(page).getByRole('button', { name: '检查更新' }).waitFor()
    assert.equal(await action.count(), 0)
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'current' }, { canRemoveCliHooks: true }))
    await action.click()
    const dialog = page.getByRole('dialog', { name: '移除星芒写入的设置' })
    await dialog.getByRole('button', { name: '取消' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'removeCliHooks'), [])
    await action.click()
    await dialog.waitFor()
    await readTheQuestion(page)
    await dialog.getByRole('button', { name: '确认移除' }).click()
    await dialog.getByRole('button', { name: '正在移除' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await dialog.getByRole('button', { name: '取消' }).isDisabled(), true)
    assert.deepEqual(await called(page, 'removeCliHooks'), [[]])
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByRole('alert').waitFor()
    assert.match(await dialog.innerText(), /请先保留星芒.*Claude Code/)
    assert.doesNotMatch(await dialog.innerText(), /废纸篓/)
    await dialog.getByRole('button', { name: '重试' }).click()
    await dialog.getByRole('button', { name: '正在移除' }).waitFor()
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText(/完全退出星芒.*废纸篓/).waitFor()
    assert.deepEqual(await called(page, 'removeCliHooks'), [[], []])
    assert.deepEqual(await called(page, 'install'), [])
    await dialog.getByRole('button', { name: '知道了' }).click()
    await dialog.waitFor({ state: 'detached' })
  })

  check('the Mac cleanup action stays hidden on Windows even with an inconsistent host flag', async (page) => {
    await openSettings(page, { platform: 'windows' }, '版本更新')
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'current' }, { canRemoveCliHooks: true, pausedAfterRollback: true }))
    await settings(page).getByText('已暂停自动更新', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '移除星芒写入的设置' }).count(), 0)
  })

  check('a legacy startup update choice stays independent of automatic downloads and manual checks', async (page) => {
    await openSettings(page, { deviceSettings: { checkUpdatesOnStart: false } }, '版本更新')
    const panel = settings(page)
    await panel.getByRole('switch', { name: '启动时检查新版本', checked: false }).click()
    await panel.getByRole('switch', { name: '启动时检查新版本', checked: true }).waitFor()
    await panel.getByRole('switch', { name: '自动下载更新', checked: true }).click()
    await panel.getByRole('switch', { name: '自动下载更新', checked: false }).waitFor()
    assert.deepEqual(await called(page, 'updateSettings'), [[{ checkUpdatesOnStart: true }], [{ downloadUpdatesAutomatically: false }]])
    assert.deepEqual(await called(page, 'check'), [])
  })

  check('a rollback pauses automatic updates without changing preferences or blocking manual installation', async (page) => {
    await openSettings(page, {}, '版本更新')
    const panel = settings(page)
    const automatic = panel.getByRole('switch', { name: '自动下载更新' })
    await automatic.waitFor()
    const startup = panel.getByRole('switch', { name: '启动时检查新版本' })
    assert.equal(await startup.getAttribute('aria-checked'), 'true')
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'current' }, { pausedAfterRollback: true }))
    await panel.getByText('已暂停自动更新', { exact: true }).waitFor()
    assert.equal(await panel.getByText('已是最新版本').count(), 0)
    assert.equal(await automatic.count(), 0)
    assert.equal(await startup.count(), 0)
    await panel.getByRole('button', { name: '检查更新' }).click()
    await panel.getByText('有新版本 v1.0.1').waitFor()
    assert.equal((await called(page, 'download')).length, 0)
    await panel.getByRole('button', { name: '下载更新' }).click()
    await panel.getByText('25.0 MB / 100 MB · 2.0 MB/秒').waitFor()
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'ready', version: '1.0.1' }))
    await panel.getByText('重启后可能弹出系统密码框').waitFor()
    assert.equal((await called(page, 'install')).length, 0)
    await panel.getByRole('button', { name: '重启更新' }).click()
    assert.equal((await called(page, 'install')).length, 1)
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'current' }, { pausedAfterRollback: false }))
    await automatic.waitFor()
    assert.equal(await automatic.getAttribute('aria-checked'), 'true')
    assert.equal(await startup.getAttribute('aria-checked'), 'true')
    assert.equal((await called(page, 'updateSettings')).length, 0)
  })

  check('a Mac signature rejection opens the download page only on request, even before sign-in', async (page) => {
    await openHost(page, { platform: 'macos', signedOut: true, held: 'openDownloadPage', downloadPageFails: true })
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(() => window.fakeHost.emit('window', { type: 'page-requested', page: 'updates' }))
    const panel = settings(page)
    const openPage = panel.getByRole('button', { name: '打开下载页', exact: true })
    await panel.getByRole('button', { name: '检查更新' }).waitFor()
    assert.equal(await openPage.count(), 0)
    const message = '请下载新的安装包，退出星芒后盖上去，登录和作品都在。'
    await page.evaluate((message) => window.fakeHost.setUpdate({
      status: 'failed', version: '1.0.1', failedStep: 'install', manualInstallOnly: true, canOpenDownloadPage: true, message,
    }), message)
    await panel.getByText(message, { exact: true }).waitFor()
    await panel.getByText(/首次打开新版.*钥匙串.*拒绝.*重新登录/).waitFor()
    assert.equal(await panel.getByRole('button', { name: /重启更新|重新安装|重新下载/ }).count(), 0)
    assert.deepEqual(await called(page, 'openDownloadPage'), [])
    assert.equal(await openPage.count(), 1)
    await openPage.dblclick()
    assert.deepEqual(await called(page, 'openDownloadPage'), [[]])
    await page.evaluate(() => window.fakeHost.release())
    await page.getByText('下载页未能打开，请重试').waitFor()
    await openPage.click()
    assert.deepEqual(await called(page, 'openDownloadPage'), [[], []])
    await page.evaluate(() => window.fakeHost.release())
    for (const name of ['check', 'download', 'install']) assert.deepEqual(await called(page, name), [])
  })

  check('an update is checked, downloaded and installed from the same page', async (page) => {
    await openSettings(page, {}, '版本更新')
    await settings(page).getByRole('button', { name: '检查更新' }).click()
    await settings(page).getByRole('button', { name: '下载更新' }).click()
    await settings(page).getByText('25.0 MB / 100 MB · 2.0 MB/秒').waitFor()
    assert.equal(await settings(page).getByRole('button', { name: '取消' }).count(), 0)
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'ready', version: '1.0.1' }))
    await settings(page).getByText('重启后可能弹出系统密码框').waitFor()
    await settings(page).getByRole('button', { name: '重启更新' }).click()
    assert.equal((await called(page, 'install')).length, 1)
  })

  for (const view of ['conversation', 'Bot']) {
    check(`a wide ${view} keeps the balance and recharge action in the collapsed sidebar menu`, async (page) => {
      await openHost(page, { domains: [...notificationSetup.domains, 'bots'], balance: 42.5 })
      await page.locator('.xm-wallet').getByText('$42.50').waitFor()
      if (view === 'conversation') {
        await page.evaluate(() => window.fakeHost.requestConversation('finished'))
        await expectRequestedConversation(page)
      } else {
        await page.getByRole('button', { name: /^Bot/ }).first().click()
        await page.getByRole('textbox', { name: '描述 Bot 的任务' }).waitFor()
      }
      await page.locator('.xm-sidebar.collapsed').waitFor()
      await openAccountMenu(page)
      await page.getByRole('menu', { name: '账号' }).waitFor()
      const recharge = page.getByRole('menuitem', { name: /余额充值/ })
      assert.equal(await recharge.count(), 1)
      assert.match(await recharge.innerText(), /\$42\.50/)
      await recharge.click()
      // 这份夹具没接支付页，充值应交给模拟的官网入口。
      assert.deepEqual(await called(page, 'openLink'), [[{ target: 'account-website' }]])
    })
  }

  check('the account switcher stays beside the icon rail on a narrow home page', async (page) => {
    await openHost(page, { balance: 42.5 })
    await page.locator('.xm-wallet').getByText('$42.50').waitFor()
    await openAccountMenu(page)
    await page.getByTitle('切换账号').waitFor()
    assert.equal(await page.getByRole('menuitem', { name: /余额充值/ }).count(), 0)
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 960, height: 560 })
    const sidebar = page.locator('.xm-sidebar.collapsed')
    await sidebar.waitFor()
    await openAccountMenu(page)
    await page.getByRole('menuitem', { name: /余额充值.*\$42\.50/ }).waitFor()
    await page.getByTitle('切换账号').click()
    const switcher = page.getByRole('menu', { name: '切换账号' })
    await switcher.getByRole('menuitemradio', { name: /小林/ }).waitFor()
    // 侧栏收起有一小段动画，慢机器上量到半路的宽度就对不上。
    await sidebar.evaluate(element => Promise.all(element.getAnimations().map(({ finished }) => finished.catch(() => undefined))))
    const right = await sidebar.evaluate(element => element.getBoundingClientRect().right)
    const left = await switcher.evaluate(element => element.getBoundingClientRect().left)
    assert.ok(left >= right, `switcher starts at ${left}, sidebar ends at ${right}`)
  })

  check('switching accounts, or going to sign in to another one, can always be backed out of', async (page) => {
    await openSettings(page)
    await page.keyboard.press('Escape')
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /小林/ }).click()
    await page.getByText('已切换到 小林').waitFor()
    assert.deepEqual(await called(page, 'switchAccount'), [[{ savedAccountId: 's8' }]])
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /old/ }).click()
    // 存着的密码是当前这个账号的，不能拿去登另一个。
    const password = page.getByLabel('密码', { exact: true })
    await password.fill('demo-password')
    assert.equal(await page.locator('.login-form input').first().inputValue(), 'old')
    await password.press('Enter')
    await page.getByRole('heading', { name: '两步验证' }).waitFor()
    await page.getByRole('button', { name: '返回', exact: true }).click()
    await page.getByText('原密码已失效').waitFor()
    assert.equal((await called(page, 'cancelCode')).length, 1)
    await page.getByRole('button', { name: '返回 示例' }).click()
    await page.locator('.composer').waitFor()
  })

  check('a refused keychain says what to do and offers to reopen the app, when switching and when signing in', async (page) => {
    await openSettings(page, { keychainRefused: true })
    await page.keyboard.press('Escape')
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /小林/ }).click()
    await page.getByText('Mac 钥匙串未授权').waitFor()
    await page.getByRole('button', { name: '重新打开星芒' }).click()
    assert.equal((await called(page, 'restartApp')).length, 1)
    await page.getByRole('menuitemradio', { name: /old/ }).click()
    const password = page.getByLabel('密码', { exact: true })
    await password.fill('demo-password')
    await password.press('Enter')
    await page.getByText('Mac 钥匙串未授权').waitFor()
    // 密码没错，不清也不标红；整句和按钮要看得全。
    assert.equal(await password.inputValue(), 'demo-password')
    const reopen = page.getByRole('button', { name: '重新打开星芒' })
    const [button, submit] = [await reopen.boundingBox(), await page.locator('.login-submit').boundingBox()]
    assert.ok(button.y + button.height <= submit.y, 'the message must not run under the sign-in button')
    await reopen.click()
    assert.equal((await called(page, 'restartApp')).length, 2)
  })

  check('opening without a network still reaches the settings of this computer and signs in once it is back', async (page) => {
    await openHost(page, { offline: true, drafts: [{ conversationId: null, text: '上次没有写完' }] })
    await page.locator('.composer').getByText('暂时无法连接').first().waitFor()
    assert.equal(await page.getByText('正在读取可用的 AI').count(), 0)
    await page.context().setOffline(true)
    await page.locator('.composer').getByText('网络已断开').first().waitFor()
    const input = page.locator('.composer textarea')
    await input.fill('离线时接着写')
    await page.context().setOffline(false)

    await page.locator('.composer').getByRole('button', { name: '重试' }).click()
    await page.getByText('仍无法连接，请检查网络后重试').waitFor()

    await page.evaluate(() => window.fakeHost.emit('window', { type: 'page-requested', page: 'settings' }))
    await settings(page).getByRole('heading', { name: '通用设置' }).waitFor()
    for (const name of ['外观设置', '网络设置', '数据隐私', '版本更新']) assert.equal(await settings(page).getByRole('button', { name, exact: true }).count(), 1)
    for (const name of [/账号资料/, 'API Key', '对话偏好', '订单发票']) assert.equal(await settings(page).getByRole('button', { name }).count(), 0)
    await settings(page).getByRole('button', { name: '网络设置', exact: true }).click()

    await page.evaluate(() => { window.fakeHost.networkBack(); void window.xingmangUi.window.retrySignIn() })
    // 连上以后接着看这一页，跟账号有关的几页也回来了。
    await settings(page).getByRole('button', { name: /账号资料/ }).waitFor()
    await settings(page).getByRole('heading', { name: '网络设置' }).waitFor()
    await settings(page).getByRole('button', { name: '关闭' }).click()
    assert.equal(await page.getByText('暂时无法连接').count(), 0)
    assert.equal(await input.inputValue(), '上次没有写完\n离线时接着写')
  })

  check('a page opened before the sign-in is back never asks to sign in, and reads itself once it is', async (page) => {
    await openHost(page, { offline: true, domains: ['settings', 'automations'] })
    await page.getByRole('button', { name: '自动任务' }).click()
    await page.getByRole('heading', { name: '暂时无法连接' }).waitFor()
    const main = page.locator('.xm-page-error')
    await main.getByRole('button', { name: '重试' }).click()
    await page.getByText('仍无法连接，请检查网络后重试').waitFor()
    assert.equal(await page.getByText('请先登录').count(), 0)
    assert.deepEqual(await called(page, 'readAutomations'), [])
    await page.getByRole('button', { name: '历史对话' }).click()
    await page.getByRole('heading', { name: '暂时无法连接' }).waitFor()
    await page.getByRole('button', { name: '自动任务' }).click()

    await page.evaluate(() => window.fakeHost.networkBack())
    await main.getByRole('button', { name: '重试' }).click()
    // 留在这一页，自己去读。
    await page.locator('.xm-main, main').first().getByText('自动任务读取失败').waitFor()
    assert.equal(await page.getByRole('heading', { name: '暂时无法连接' }).count(), 0)
  })

  check('a retry that finds the sign-in gone goes to the sign-in page without blaming the network', async (page) => {
    await openHost(page, { offline: true, signInLost: true })
    await page.locator('.composer').getByRole('button', { name: '重试' }).click()
    await page.locator('.login-form').waitFor()
    await page.waitForTimeout(200)
    assert.equal(await page.getByText('仍无法连接').count(), 0)
  })

  check('a refused keychain is explained as soon as the sign-in page opens', async (page) => {
    await openHost(page, { signedOut: true, keychainRefused: true })
    await page.getByText('Mac 钥匙串未授权').waitFor()
    assert.equal(await page.getByRole('button', { name: '切回经典界面' }).count(), 0)
    assert.deepEqual(await called(page, 'login'), [])
    await page.getByRole('button', { name: '重新打开星芒' }).click()
    assert.equal((await called(page, 'restartApp')).length, 1)
  })

  check('a refused keychain still lets a signed-out trial switch once without a tray or a login', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openHost(page, { trial: true, signedOut: true, keychainRefused: true, platform: 'macos', held: 'returnToClassic' })
    await page.getByText('Mac 钥匙串未授权').waitFor()
    const button = page.getByRole('button', { name: '切回经典界面' })
    assert.equal(await button.count(), 1)
    assert.equal(await page.getByRole('button', { name: '联系客服', exact: true }).isVisible(), true)
    await button.dblclick()
    assert.equal(await button.isDisabled(), true)
    assert.deepEqual(await called(page, 'returnToClassic'), [[]])
    await page.evaluate(() => window.fakeHost.release())
    await page.getByText('正在切回经典界面').waitFor()
    for (const name of ['login', 'restartApp', 'logout']) assert.deepEqual(await called(page, name), [])
  })

  check('a failed trial switch keeps the login draft and allows retry on Windows', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openHost(page, { trial: true, signedOut: true, capabilities: { supportsSavedAccountSwitch: false }, switchFailed: true, theme: 'dark', held: 'returnToClassic' })
    const field = page.locator('[data-login-field="u"]')
    await field.fill('draft@example.com')
    const button = page.getByRole('button', { name: '切回经典界面' })
    assert.equal(await button.count(), 1)
    await button.press('Enter')
    assert.equal(await button.getAttribute('aria-busy'), 'true')
    // 等浏览器把忙碌态画出来再查焦点，不能靠下一次 press 自动聚焦。
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await button.evaluate((node) => node === document.activeElement), true)
    assert.equal(await button.evaluate((node) => node.disabled), false)
    assert.equal(await button.getAttribute('aria-disabled'), 'true')
    await page.keyboard.press('Space')
    assert.deepEqual(await called(page, 'returnToClassic'), [[]])
    await page.evaluate(() => window.fakeHost.release())
    await page.getByText('未切回经典界面，请重试').waitFor()
    assert.equal(await field.inputValue(), 'draft@example.com')
    assert.equal(await button.evaluate((node) => node === document.activeElement), true)
    await page.keyboard.press('Enter')
    assert.deepEqual(await called(page, 'returnToClassic'), [[], []])
    await page.evaluate(() => window.fakeHost.release())
    assert.deepEqual(await called(page, 'login'), [])
  })

  check('cancelling a trial switch leaves the sign-in form and its original notice alone', async (page) => {
    await openHost(page, { trial: true, signedOut: true, keychainRefused: true, switchCancelled: true, held: 'returnToClassic' })
    const notice = page.getByText('Mac 钥匙串未授权')
    await notice.waitFor()
    const button = page.getByRole('button', { name: '切回经典界面' })
    await button.press('Enter')
    assert.equal(await button.getAttribute('aria-busy'), 'true')
    await page.evaluate(() => window.fakeHost.release())
    await page.locator('.login-footer [aria-busy="true"]').waitFor({ state: 'detached' })
    assert.equal(await page.getByText(/正在切回经典界面|未切回经典界面/).count(), 0)
    assert.equal(await notice.isVisible(), true)
    assert.equal(await page.locator('[data-login-field="u"]').inputValue(), 'demo')
    assert.equal(await button.isEnabled(), true)
    assert.equal(await button.evaluate((node) => node === document.activeElement), true)
    assert.deepEqual(await called(page, 'returnToClassic'), [[]])
  })

  for (const key of ['Enter', 'Space']) {
    check(`a held ${key} cannot repeat a cancelled trial switch`, async (page) => {
      await openHost(page, { trial: true, signedOut: true, switchCancelled: true, held: 'returnToClassic' })
      const field = page.locator('[data-login-field="u"]')
      await field.fill('draft@example.com')
      const password = page.locator('[data-login-field="pwd"]')
      await password.fill('typed-password')
      const button = page.getByRole('button', { name: '切回经典界面' })
      await button.focus()
      if (key === 'Space') {
        await page.keyboard.press('Enter')
        for (let i = 0; i < 12; i++) await page.keyboard.press(i % 2 ? 'Enter' : 'Space')
      }
      await page.keyboard.down(key)
      try {
        assert.equal(await button.getAttribute('aria-busy'), 'true')
        await page.evaluate(() => window.fakeHost.release())
        await page.locator('.login-footer [aria-busy="true"]').waitFor({ state: 'detached' })
        // 回车在按下时触发，空格在松开时触发。两种按键都跨过了退出确认。
        if (key === 'Enter') await page.keyboard.down('Enter')
      } finally {
        await page.keyboard.up(key)
      }
      assert.deepEqual(await called(page, 'returnToClassic'), [[]])
      assert.equal(await button.evaluate((node) => node === document.activeElement), true)
      assert.equal(await field.inputValue(), 'draft@example.com')
      assert.equal(await password.inputValue(), 'typed-password')
      await page.keyboard.press(key)
      assert.deepEqual(await called(page, 'returnToClassic'), [[], []])
      await page.evaluate(() => window.fakeHost.release())
    })
  }

  check('a trial hides the switch during password reset verification including backup codes', async (page) => {
    await openHost(page, { trial: true, signedOut: true, requireTwoFactor: true })
    const button = page.getByRole('button', { name: '切回经典界面' })
    await button.waitFor()
    await page.getByRole('button', { name: '忘记密码？' }).click()
    await page.locator('[data-login-field="u"]').fill('demo@example.com')
    await page.getByRole('button', { name: '发送邮件' }).click()
    await page.locator('[data-login-field="lnk"]').fill('https://example.com/user/reset?token=9f2c4be1a07d4c8e')
    await page.locator('[data-login-field="npw"]').fill('newpass123')
    await page.getByRole('button', { name: '保存并登录' }).click()
    const verify = page.getByRole('heading', { name: '两步验证' })
    await verify.waitFor()
    assert.equal(await button.count(), 0)
    assert.equal(await page.getByText('密码已重置').count(), 0)
    await page.getByRole('button', { name: '使用备用码' }).click()
    await page.getByRole('heading', { name: '使用备用码' }).waitFor()
    assert.equal(await button.count(), 0)
    const back = page.getByRole('button', { name: '返回', exact: true })
    await back.click()
    await verify.waitFor()
    assert.equal(await button.count(), 0)
    await back.click()
    await button.waitFor()
    assert.deepEqual(await called(page, 'cancelCode'), [[]])
    // 普通密码登录的两步验证没有待生效的新密码。
    await page.getByLabel('密码', { exact: true }).fill('typed-password')
    await page.locator('.login-submit').click()
    await verify.waitFor()
    assert.equal(await button.isVisible(), true)
    assert.deepEqual(await called(page, 'returnToClassic'), [])
  })

  check('signing in to another account while a trial session is active offers no interface switch', async (page) => {
    await openHost(page, { trial: true })
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /old/ }).click()
    await page.getByRole('button', { name: '返回 示例' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '切回经典界面' }).count(), 0)
    assert.deepEqual(await called(page, 'returnToClassic'), [])
  })

  check('extra clicks on the sign-in button do not reach the home page', async (page) => {
    await openHost(page, { signedOut: true })
    // 记住的账号和密码已经填好。
    const button = await page.locator('.login-submit').boundingBox()
    const point = [button.x + button.width / 2, button.y + button.height / 2]
    await page.mouse.click(...point)
    await page.locator('.composer').waitFor()
    // 首页的卡片正好在「登录」原来的位置上。
    await page.mouse.click(...point)
    await page.mouse.click(...point, { clickCount: 2 })
    const words = page.locator('.composer textarea, .composer [contenteditable]').first()
    const read = () => words.evaluate((element) => element.value ?? element.textContent)
    assert.equal(await read(), '')
    // 停一下再点，照常能用。
    await page.waitForTimeout(700)
    await page.mouse.click(...point)
    await page.waitForFunction(() => { const element = document.querySelector('.composer textarea, .composer [contenteditable]'); return (element.value ?? element.textContent) !== '' })
  })

  check('the first click counts when the sign-in did not come from a click on the button', async (page) => {
    await openHost(page, { signedOut: true })
    const button = await page.locator('.login-submit').boundingBox()
    const point = [button.x + button.width / 2, button.y + button.height / 2]
    await page.locator('.login-submit').press('Enter')
    await page.locator('.composer').waitFor()
    await page.mouse.click(...point)
    await page.waitForFunction(() => { const element = document.querySelector('.composer textarea, .composer [contenteditable]'); return (element.value ?? element.textContent) !== '' })
  })

  const requestPage = (page, target) => page.evaluate((wanted) => window.fakeHost.emit('window', { type: 'page-requested', page: wanted, source: 'notification' }), target)
  const requestFromMenu = (page, target) => page.evaluate((wanted) => window.fakeHost.emit('window', { type: 'page-requested', page: wanted }), target)

  for (const platform of ['windows', 'macos']) {
    check(`the ${platform} menu asks before leaving a nickname for settings or updates`, async (page) => {
      await openSettings(page, { ...notificationSetup, platform })
      const name = settings(page).getByRole('textbox', { name: '昵称' })
      const question = page.getByRole('dialog', { name: '有没保存的内容' })
      for (const target of ['updates', 'settings']) {
        await settings(page).getByRole('button', { name: /账号资料/ }).click()
        await settings(page).getByRole('button', { name: '修改昵称' }).click()
        await name.fill('先编辑')
        await requestFromMenu(page, target)
        await question.getByText('昵称还没保存，现在离开就没了。').waitFor({ timeout: 5000 })
        await question.getByRole('button', { name: '继续编辑' }).click()
        await question.waitFor({ state: 'detached' })
        assert.equal(await name.inputValue(), '先编辑')

        await requestFromMenu(page, target)
        await question.waitFor()
        // 后点的菜单不能换掉这次确认的去处。
        await requestFromMenu(page, target === 'updates' ? 'settings' : 'updates')
        await readTheQuestion(page)
        await question.getByRole('button', { name: '不保存' }).click()
        await question.waitFor({ state: 'detached' })
        await settings(page).getByRole('heading', { name: target === 'updates' ? '版本更新' : '账号资料' }).waitFor()
        assert.equal(await name.count(), 0)
        assert.deepEqual(await called(page, 'rename'), [])
      }
    })
  }

  for (const [platform, target] of [['windows', 'updates'], ['macos', 'settings']]) {
    for (const first of ['nickname', 'instructions']) {
      check(`the ${platform} menu names both settings drafts after editing ${first} first`, async (page) => {
        await openSettings(page, { ...notificationSetup, platform })
        const dialog = settings(page)
        const profile = () => dialog.getByRole('button', { name: /账号资料/ }).click()
        const name = dialog.getByRole('textbox', { name: '昵称' })
        const preferences = () => dialog.getByRole('button', { name: '对话偏好', exact: true }).click()
        const edit = () => dialog.getByRole('button', { name: '编辑' }).click()
        const text = page.getByRole('dialog', { name: '自定义指令' }).getByRole('textbox', { name: '自定义指令' })
        const question = page.getByRole('dialog', { name: '有没保存的内容' })
        async function changeName() {
          await profile()
          await dialog.getByRole('button', { name: '修改昵称' }).click()
          await name.fill('待改的昵称')
        }
        if (first === 'nickname') await changeName()
        await preferences()
        await edit()
        await text.fill('保留这段话')
        await page.keyboard.press('Escape')
        await dialog.getByText('有未保存的修改').waitFor()
        if (first === 'instructions') await changeName()

        await requestFromMenu(page, target)
        await question.waitFor({ timeout: 5000 })
        const warning = await question.innerText()
        assert.match(warning, /昵称/)
        assert.match(warning, /自定义指令/)
        assert.doesNotMatch(warning, /待改的昵称|保留这段话/)
        await question.getByRole('button', { name: '继续编辑' }).click()
        await profile()
        assert.equal(await name.inputValue(), '待改的昵称')
        await preferences()
        await edit()
        assert.equal(await text.inputValue(), '保留这段话')
        await page.keyboard.press('Escape')
        await text.waitFor({ state: 'detached' })

        await requestFromMenu(page, target)
        await question.waitFor()
        await readTheQuestion(page)
        await question.getByRole('button', { name: '不保存' }).click()
        await dialog.getByRole('heading', { name: target === 'updates' ? '版本更新' : '账号资料' }).waitFor()
        await profile()
        await dialog.getByRole('button', { name: '修改昵称' }).waitFor()
        assert.equal(await name.count(), 0)
        await preferences()
        await edit()
        assert.equal(await text.inputValue(), '')
        assert.deepEqual(await called(page, 'rename'), [])
        assert.deepEqual(await called(page, 'saveInstructions'), [])
      })
    }
  }

  check('a tray update cannot offer to discard a submitted nickname', async (page) => {
    await openSettings(page, { ...notificationSetup, held: 'rename' })
    const dialog = settings(page)
    await dialog.getByRole('button', { name: '修改昵称' }).click()
    await dialog.getByRole('textbox', { name: '昵称' }).fill('已提交')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await dialog.getByRole('button', { name: '通用设置' }).click()
    await requestFromMenu(page, 'updates')
    const leave = page.getByRole('button', { name: /^(不保存|仍然离开)$/ })
    await leave.waitFor({ timeout: 5000 })
    assert.equal(await leave.innerText(), '仍然离开')
    await page.getByText(/离开后仍可能存上/).waitFor()
    await readTheQuestion(page)
    await leave.click()
    await dialog.getByRole('heading', { name: '版本更新' }).waitFor()
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByRole('button', { name: /账号资料/ }).click()
    await dialog.getByText('已提交', { exact: true }).waitFor()
    assert.deepEqual(await called(page, 'rename'), [[{ displayName: '已提交' }]])
  })

  check('a pending rename and a separate settings draft have different leave warnings', async (page) => {
    await openSettings(page, { ...notificationSetup, held: 'rename' })
    const dialog = settings(page)
    await dialog.getByRole('button', { name: '修改昵称' }).click()
    await dialog.getByRole('textbox', { name: '昵称' }).fill('已提交')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await dialog.getByRole('button', { name: '对话偏好' }).click()
    await dialog.getByRole('button', { name: '编辑' }).click()
    await page.getByRole('dialog', { name: '自定义指令' }).getByRole('textbox').fill('还要再改')
    await page.keyboard.press('Escape')
    await dialog.getByText('有未保存的修改').waitFor()
    await requestFromMenu(page, 'settings')
    const pending = page.getByRole('dialog', { name: '昵称', exact: true })
    await pending.getByText(/离开后仍可能存上/).waitFor({ timeout: 5000 })
    await pending.getByText(/自定义指令.*还没保存/).waitFor()
    await pending.getByRole('button', { name: '留在这里' }).click()
    await dialog.getByRole('button', { name: /账号资料/ }).click()
    const name = dialog.getByRole('textbox', { name: '昵称' })
    await name.waitFor()
    assert.equal(await name.isEditable(), true)
    await name.fill('新的一稿')
    await page.evaluate(() => window.fakeHost.release())
    await page.getByText('昵称已修改').waitFor()
    assert.equal(await name.inputValue(), '新的一稿')
    await requestFromMenu(page, 'updates')
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    await question.waitFor()
    assert.match(await question.innerText(), /昵称/)
    assert.match(await question.innerText(), /自定义指令/)
    assert.deepEqual(await called(page, 'rename'), [[{ displayName: '已提交' }]])
  })

  check('a menu update keeps unsent home text without asking to discard it', async (page) => {
    await openHost(page)
    const input = page.locator('.composer textarea, .composer [contenteditable]').first()
    await input.fill('等我回来接着写')
    await requestFromMenu(page, 'updates')
    await settings(page).getByRole('button', { name: '检查更新' }).waitFor()
    assert.equal(await page.getByRole('dialog', { name: '有没保存的内容' }).count(), 0)
    await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await settings(page).waitFor({ state: 'detached' })
    assert.equal(await input.evaluate((element) => element.value ?? element.textContent), '等我回来接着写')
  })

  check('an expired login cancels the menu question and blocks further settings requests', async (page) => {
    await openSettings(page)
    await settings(page).getByRole('button', { name: '修改昵称' }).click()
    await settings(page).getByRole('textbox', { name: '昵称' }).fill('尚未保存')
    await requestFromMenu(page, 'updates')
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    await question.waitFor({ timeout: 5000 })
    await page.evaluate(() => window.fakeHost.emit('account', {
      type: 'session-expired', sessionRevision: 2, notice: { expiredUserId: 7, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' },
    }))
    const login = page.getByRole('dialog', { name: '重新登录' })
    await login.waitFor()
    await question.waitFor({ state: 'detached' })
    await requestFromMenu(page, 'settings')
    await settle(page)
    assert.equal(await settings(page).count(), 0)
    assert.equal(await login.count(), 1)
    assert.deepEqual(await called(page, 'rename'), [])
  })

  check('a tray update is ignored during close confirmation but an update notification waits', async (page) => {
    await openSettings(page, notificationSetup)
    await settings(page).getByRole('button', { name: '修改昵称' }).click()
    const name = settings(page).getByRole('textbox', { name: '昵称' })
    await name.fill('先编辑')
    await askToClose(page, 'before-menu-update')
    const closing = page.getByRole('dialog', { name: '关闭窗口' })
    await closing.waitFor()
    await requestFromMenu(page, 'updates')
    await settle(page)
    assert.equal(await closing.count(), 1)
    await page.keyboard.press('Escape')
    await closing.waitFor({ state: 'detached' })
    await settle(page)
    assert.equal(await page.getByRole('dialog', { name: '有没保存的内容' }).count(), 0)
    assert.equal(await name.inputValue(), '先编辑')
    await settings(page).getByRole('button', { name: '取消', exact: true }).click()
    await askToClose(page, 'before-system-update')
    await closing.waitFor()
    await requestPage(page, 'updates')
    await settle(page)
    const checkUpdates = settings(page).getByRole('button', { name: '检查更新' })
    assert.equal(await checkUpdates.count(), 0)
    await page.keyboard.press('Escape')
    await closing.waitFor({ state: 'detached' })
    await checkUpdates.waitFor({ timeout: 5000 })
  })

  check('a page notification waits for the close dialog before asking about an unfinished nickname', async (page) => {
    await openSettings(page, notificationSetup)
    await settings(page).getByRole('button', { name: '修改昵称' }).click()
    const name = settings(page).getByRole('textbox', { name: '昵称' })
    await name.fill('还没改完')
    await askToClose(page, 'before-notification')
    const closing = page.getByRole('dialog', { name: '关闭窗口' })
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    await closing.waitFor()
    await requestPage(page, 'home')
    await settle(page)
    assert.equal(await question.count(), 0)
    assert.equal(await closing.count(), 1)
    await page.keyboard.press('Escape')
    await closing.waitFor({ state: 'detached' })
    await question.getByText('昵称还没保存，现在离开就没了。').waitFor({ timeout: 5000 })
    await question.getByRole('button', { name: '继续编辑' }).click()
    await settle(page)
    assert.equal(await name.inputValue(), '还没改完')
    assert.equal(await question.count(), 0)
    await settings(page).getByRole('button', { name: '取消', exact: true }).click()
    await name.waitFor({ state: 'detached' })
  })

  check('a system notification closes the search panel before showing the destination', async (page) => {
    await openHost(page)
    await page.getByRole('button', { name: '搜索' }).first().click()
    const search = page.getByRole('dialog', { name: '搜索' })
    await search.waitFor()
    await requestPage(page, 'updates')
    await settings(page).getByRole('button', { name: '检查更新' }).waitFor()
    assert.equal(await search.count(), 0)
  })

  check('a page notification held by a simultaneous close question expires with the account', async (page) => {
    await openHost(page, notificationSetup)
    await page.evaluate(() => {
      window.fakeHost.emit('closeWindow', { type: 'close-asked', requestId: 'together', runningTaskCount: 1 })
      window.fakeHost.emit('window', { type: 'page-requested', page: 'updates', source: 'notification' })
    })
    const closing = page.getByRole('dialog', { name: '关闭窗口' })
    await closing.waitFor()
    await settle(page)
    assert.equal(await settings(page).count(), 0)
    await page.evaluate(async () => {
      const session = (await window.xingmangUi.account.getSession()).data
      window.fakeHost.emit('account', { type: 'session-changed', sessionRevision: 2, session: {
        ...session, sessionRevision: 2, account: { userId: 8, username: 'lin', displayName: '小林', group: null },
      } })
    })
    await settle(page)
    await page.keyboard.press('Escape')
    await closing.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: /小林/ }).first().waitFor()
    await settle(page)
    assert.equal(await settings(page).count(), 0)
  })

  check('a system notification waits for the settings draft and cannot replace a pending question', async (page) => {
    await openSettings(page)
    await settings(page).getByRole('button', { name: '修改昵称' }).click()
    const name = settings(page).getByRole('textbox', { name: '昵称' })
    await name.fill('留在这里的名字')
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    await requestPage(page, 'updates')
    await question.or(settings(page).getByRole('button', { name: '检查更新' })).first().waitFor()
    assert.equal(await question.count(), 1)
    await question.getByRole('button', { name: '继续编辑' }).click()
    assert.equal(await name.inputValue(), '留在这里的名字')
    await requestPage(page, 'updates')
    await question.waitFor()
    await requestPage(page, 'home')
    await readTheQuestion(page)
    await question.getByRole('button', { name: '不保存' }).click()
    await settings(page).getByRole('button', { name: '检查更新' }).waitFor()
    await settings(page).getByRole('button', { name: /账号资料/ }).click()
    await settings(page).getByText('demo@example.com').waitFor()
    assert.equal(await name.count(), 0)
    await settings(page).getByRole('button', { name: '修改昵称' }).click()
    await requestPage(page, 'home')
    await question.or(settings(page)).first().waitFor({ state: 'detached' })
    assert.equal(await question.count(), 0)
  })

  check('neither a menu request nor a system notification changes the page behind the account login', async (page) => {
    await openHost(page)
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /old/ }).click()
    const back = page.getByRole('button', { name: '返回 示例' })
    await back.waitFor()
    await requestFromMenu(page, 'settings')
    await requestPage(page, 'updates')
    await back.click()
    await page.locator('.composer').waitFor()
    assert.equal(await settings(page).count(), 0)
  })

  check('a system notification for another account only shows a notice', async (page) => {
    await openHost(page)
    await page.evaluate(() => window.fakeHost.emit('window', { type: 'notification-account-mismatch' }))
    await page.getByText('这是另一个账号的消息', { exact: true }).waitFor()
    assert.equal(await settings(page).count(), 0)
    assert.equal(await page.locator('.composer').count(), 1)
  })

  check('the tray opens the settings of this computer before anyone signs in', async (page) => {
    await openHost(page, { signedOut: true })
    const request = (wanted) => page.evaluate((target) => window.fakeHost.emit('window', { type: 'page-requested', page: target }), wanted)
    await request('settings')
    await settings(page).getByRole('heading', { name: '通用设置' }).waitFor()
    assert.equal(await settings(page).getByRole('button', { name: 'API Key' }).count(), 0)
    await settings(page).getByRole('button', { name: '数据隐私', exact: true }).click()
    await settings(page).getByRole('switch', { name: '自动发送错误报告' }).waitFor()
    await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await request('updates')
    await settings(page).getByRole('heading', { name: '版本更新' }).waitFor()
    await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await page.locator('.login-form').waitFor()
    assert.equal(await page.locator('.login-form input').first().inputValue(), 'demo')
  })

  check('leaving the password reset by keyboard puts the sign-in page back as it was', async (page) => {
    await openHost(page, { signedOut: true })
    const account = page.locator('[data-login-field="u"]')
    const forgot = page.getByRole('button', { name: '忘记密码？' })
    const back = () => page.getByRole('heading', { name: '登录星芒 AI' }).waitFor()
    for (const key of ['Escape', 'Alt+ArrowLeft']) {
      await forgot.click()
      await page.getByRole('heading', { name: '找回密码' }).waitFor()
      assert.equal(await account.inputValue(), '')
      await page.keyboard.press(key)
      await back()
      // 用户名和存着的密码都还在。
      assert.equal(await account.inputValue(), 'demo')
      await page.getByLabel('密码，已保存').waitFor()
    }
    await forgot.click()
    await account.fill('new@example.com')
    await page.getByRole('button', { name: '返回', exact: true }).click()
    await back()
    assert.equal(await account.inputValue(), 'new@example.com')
    assert.equal(await page.getByLabel('密码，已保存').count(), 0)

    await page.getByLabel('密码', { exact: true }).fill('typed-password')
    await forgot.click()
    await page.keyboard.press('Escape')
    await back()
    assert.equal(await account.inputValue(), 'new@example.com')
    assert.equal(await page.getByLabel('密码', { exact: true }).inputValue(), 'typed-password')
  })

  check('switching accounts asks first while a conversation is being answered', async (page) => {
    await openSettings(page, { answering: true })
    await page.keyboard.press('Escape')
    await openAccountMenu(page)
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /小林/ }).click()
    await page.getByText('1 个对话正在进行').waitFor()
    assert.equal((await called(page, 'switchAccount')).length, 0)
    await page.getByRole('button', { name: '取消', exact: true }).click()
    // 「继续切换」压在「添加账号」和最后一个账号上，双击的第二下不能算。
    const cards = await page.locator('.account-switcher > .xm-popover-card').evaluateAll((all) => all.map((card) => { const { paddingTop, marginTop } = getComputedStyle(card); return `${paddingTop} ${marginTop}` }))
    assert.deepEqual(cards, ['6px 0px', '6px 7px'])
    const question = page.getByRole('alertdialog', { name: '切换账号' })
    await page.getByRole('menuitem', { name: '添加账号' }).dblclick()
    await question.waitFor()
    assert.equal(await page.getByLabel('密码', { exact: true }).count(), 0)
    await question.getByRole('button', { name: '取消' }).click()
    await page.getByRole('menuitemradio', { name: /小林/ }).dblclick()
    await question.waitFor()
    assert.equal((await called(page, 'switchAccount')).length, 0)
    await readTheQuestion(page)
    await page.getByRole('button', { name: '继续切换' }).click()
    await page.getByText('已切换到 小林').waitFor()
    assert.equal((await called(page, 'switchAccount')).length, 1)
  })

  check('the tray and the menu open the settings on the page that was asked for', async (page) => {
    await openSettings(page)
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    await page.evaluate(() => window.fakeHost.emit('window', { type: 'page-requested', page: 'updates' }))
    await settings(page).getByRole('button', { name: '检查更新' }).waitFor()
    // 充值还没接进设置，左边不能列一个点了没反应的。
    assert.equal(await settings(page).getByRole('button', { name: '余额充值' }).count(), 0)
  })

  check('a downloaded update can be installed from the sidebar, after saying what the system will ask for', async (page) => {
    await openHost(page)
    const restart = page.getByRole('button', { name: '重启更新到 1.0.1' })
    await page.getByRole('button', { name: '版本 1.0.0' }).waitFor()
    assert.equal(await restart.count(), 0)
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'ready', version: '1.0.1' }))
    await restart.waitFor()
    // 刚冒出来就落在它上面的那一下，是冲着别处去的。
    await restart.dispatchEvent('click')
    const question = page.getByRole('dialog', { name: '重启更新' })
    assert.equal(await question.count(), 0)
    await readTheQuestion(page)
    // 双击的第二下不能把确认也点掉。
    await restart.dblclick()
    await question.getByText('重启后可能弹出系统密码框').waitFor()
    await question.getByRole('button', { name: '稍后' }).click()
    await question.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'install'), [])
    await restart.click()
    await readTheQuestion(page)
    await question.getByRole('button', { name: '重启更新', exact: true }).click()
    await question.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'install'), [[{ version: '1.0.1' }]])
  })

  check('an update that would not install from the sidebar opens the page that says why', async (page) => {
    await openHost(page)
    await page.evaluate(() => window.fakeHost.emit('updates', { type: 'update-changed', snapshot: { state: { status: 'ready', version: '1.0.1' }, currentVersion: '1.0.0', releases: [], required: false, needsSystemInstaller: false, installNote: null } }))
    const restart = page.getByRole('button', { name: '重启更新到 1.0.1' })
    await restart.waitFor()
    await readTheQuestion(page)
    await restart.click()
    assert.deepEqual(await called(page, 'install'), [[{ version: '1.0.1' }]])
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'failed', version: '1.0.1', failedStep: 'install', message: '安装程序被系统拦下' }))
    await settings(page).getByText('安装程序被系统拦下').waitFor()
    assert.equal(await restart.count(), 0)
  })

  check('a restart that finds the downloaded package gone says so and offers the download again', async (page) => {
    await openHost(page)
    const restart = page.getByRole('button', { name: '重启更新到 1.0.1' })
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'ready', version: '1.0.1' }, { installNote: null }))
    await restart.waitFor()
    await readTheQuestion(page)
    await restart.click()
    assert.deepEqual(await called(page, 'install'), [[{ version: '1.0.1' }]])
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'failed', version: '1.0.1', message: '未找到已下载的安装包，可能已被清理软件删除。' }))
    await settings(page).getByText('未找到已下载的安装包').waitFor()
    await settings(page).getByRole('button', { name: '重新下载' }).click()
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    // 重新下载又断了，是后台的事，不再弹一次。
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'failed', version: '1.0.1', message: '网络中断' }))
    assert.equal(await settings(page).count(), 0)
  })

  check('an update that was withdrawn takes its restart question with it, and never installs the next one unasked', async (page) => {
    await openHost(page, { domains: ['avatars', 'bots', 'settings', 'updates'], failedDomains: ['access'] })
    const ready = (version, installNote) => page.evaluate(([value, note]) => window.fakeHost.setUpdate({ status: 'ready', version: value }, note === undefined ? {} : { installNote: note }), [version, installNote])
    const withdraw = () => page.evaluate(() => window.fakeHost.setUpdate({ status: 'current' }))
    const restart = page.getByRole('button', { name: /^重启更新到/ })
    const question = page.getByRole('dialog', { name: '重启更新' })
    await ready('1.0.1', '重启后可能弹出系统密码框')
    await restart.waitFor()
    await readTheQuestion(page)
    await restart.click()
    await question.waitFor()
    await withdraw()
    await question.waitFor({ state: 'detached' })
    await ready('1.0.2', '重启后可能弹出系统密码框')
    await restart.waitFor()
    assert.equal(await question.count(), 0)

    // 停在“不保存”那一问的时候换了一版：答应的是旧的那一版，左侧栏和设置里都要重新点。
    await ready('1.0.2', null)
    await page.getByRole('button', { name: /^Bot/ }).first().click()
    await page.getByRole('textbox', { name: '描述 Bot 的任务' }).fill('每周五把三张销售表合成一份')
    const leaving = page.getByRole('dialog', { name: '有没保存的内容' })
    const swapWhileAsked = async (version) => {
      await leaving.waitFor()
      await withdraw()
      await ready(version, null)
      await readTheQuestion(page)
      await leaving.getByRole('button', { name: '不保存' }).click()
      await page.getByText(`更新已换成 ${version}，请重新点击“重启更新”`).waitFor()
    }
    await readTheQuestion(page)
    await restart.click()
    await swapWhileAsked('1.0.3')
    await page.getByRole('button', { name: '版本 1.0.0' }).click()
    await settings(page).getByRole('button', { name: '重启更新', exact: true }).click()
    await swapWhileAsked('1.0.4')
    assert.deepEqual(await called(page, 'install'), [])
  })

  check('a reinstall waits for a fresh click if the version changed during the unsaved text question', async (page) => {
    await openHost(page, { domains: ['avatars', 'bots', 'settings', 'updates'], failedDomains: ['access'] })
    await page.getByRole('button', { name: /^Bot/ }).first().click()
    await page.getByRole('textbox', { name: '描述 Bot 的任务' }).fill('每周一整理报表')
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'failed', failedStep: 'install', version: '1.0.1', message: '安装未完成' }))
    await page.getByRole('button', { name: '版本 1.0.0' }).click()
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    const discard = async () => {
      await question.waitFor()
      await readTheQuestion(page)
      await question.getByRole('button', { name: '不保存' }).click()
      await question.waitFor({ state: 'detached' })
    }
    await settings(page).getByRole('button', { name: '重新安装' }).click()
    await question.waitFor()
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'ready', version: '1.0.2' }))
    await discard()
    assert.deepEqual(await called(page, 'install'), [])
    await page.getByText('更新已换成 1.0.2，请重新点击“重启更新”').waitFor()
    await settings(page).getByRole('button', { name: '重启更新', exact: true }).click()
    await discard()
    assert.deepEqual(await called(page, 'install'), [[{ version: '1.0.2' }]])
  })

  check('an interrupted reinstall explains the new version once and leaves outdated packages for a check', async (page) => {
    await openSettings(page, {}, '版本更新')
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'failed', failedStep: 'install', version: '1.0.1', message: '安装未完成' }))
    await settings(page).getByRole('button', { name: '重新安装' }).click()
    assert.deepEqual(await called(page, 'install'), [[{ version: '1.0.1' }]])
    await page.evaluate(() => window.fakeHost.emit('updates', {
      type: 'update-changed', installChangedFrom: '1.0.1',
      snapshot: { state: { status: 'ready', version: '1.0.2' }, currentVersion: '1.0.0', releases: [], required: false, needsSystemInstaller: false, installNote: null },
    }))
    await page.getByText('更新已换成 1.0.2，请重新点击“重启更新”').waitFor()
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'outdated', version: '1.0.2' }))
    await settings(page).getByRole('button', { name: '检查更新', exact: true }).click()
    assert.deepEqual(await called(page, 'check'), [[]])
    assert.deepEqual(await called(page, 'install'), [[{ version: '1.0.1' }]])
  })

  check('the version in the corner opens the update page, and a failed download stays quiet', async (page) => {
    await openHost(page)
    const version = page.getByRole('button', { name: '版本 1.0.0' })
    await version.waitFor()
    await page.evaluate(() => window.fakeHost.setUpdate({ status: 'failed', version: '1.0.1', message: '网络中断' }))
    assert.equal(await settings(page).count(), 0)
    await version.click()
    await settings(page).getByRole('heading', { name: '版本更新' }).waitFor()
  })

  check('a conversation that starts again while its removal is being confirmed stays in the list', async (page) => {
    await openSettings(page, { answered: true })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '历史对话' }).first().click()
    await page.getByRole('button', { name: '周报，更多' }).click()
    await page.getByRole('menuitem', { name: '从列表移除' }).click()
    const dialog = page.getByRole('dialog', { name: '从列表移除' })
    const remove = dialog.getByRole('button', { name: '移除', exact: true })
    const update = (change) => page.evaluate((value) => window.fakeHost.emit('chat', { type: 'conversation-updated', sessionRevision: 1, conversation: window.fakeHost.conversation(value) }), change)
    await update({})
    await dialog.getByText('该对话正在回答，停止后才能移除。').waitFor()
    assert.equal(await remove.isDisabled(), true)
    await update({ runState: 'awaiting-answer', hasPendingRequest: true, pendingRequestKind: 'question' })
    await dialog.getByText('该对话正在等待处理，完成后才能移除。').waitFor()
    assert.equal(await remove.isDisabled(), true)
    await update({ runState: 'idle', activeTurnId: null })
    await dialog.getByRole('status').waitFor({ state: 'detached' })
    await remove.click()
    await page.getByText('已从列表移除').waitFor()
    assert.deepEqual(await called(page, 'removeConversation'), [[{ conversationId: 'c1' }]])
  })
}
