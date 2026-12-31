import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from './account-work-gate'
import { appReleaseDownloadUrl, appReleaseDownloadUrlFor } from './app-download-page'
import { createBalanceAlerts } from './balance-alerts'
import { LAUNCH_INSTALL_NOTICE_MS, buildAutoInstallNotice, createPendingUpdateStore, decideLaunchInstall, isRelaunchAfterBackgroundInstall, resolvePreviousAutoInstallFailure, shouldStillInstallAtLaunch, undoLaunchInstallAttempt, type PendingUpdateRecord } from './auto-update-install'
import { directCallPositions, enclosingFunction, innerFunction, mainWiringFiles, moduleFunction, parseWiringFile, readMainWiringSource, startupCallback } from './bootstrap/main-source.test-support'
import { claudeDesktopOfflinePackagesUrl, claudeDesktopOfflinePackagesUrlFor } from './claude-desktop-install-failure'
import { feishuDeveloperConsoleUrl } from './codex-remote-channel'
import { deepSeekPlatformApiKeysUrl } from './deepseek-platform'
import { ipcEventChannels, type AccountSubscriptionSelf } from './ipc-contract'
import { captureNotificationAccount, currentCliNotificationScope, setNotificationAccount } from './platform/renderer-delivery-bridge'
import { isRollbackInstall } from './quit-blocking-tasks'
import { isAllowedExternalUrl } from './security'
import { resolveUsableSubscription } from './subscription-summary'
import { selectQuitUpdate } from './update-install-prompt'
import type { LaunchInstallNotice, UpdateSnapshot } from './updater'
import { createWindowLifecycle } from './window-lifecycle'

// main.ts boots the whole app on import, so these read its source instead.
function mainSource() {
  return parseWiringFile(path.join(__dirname, 'main.ts'))
}

describe('main process window events', () => {
  it('checks the subscription on a 1.0 balance refresh even without opening the plans page', async () => {
    const { source } = mainSource()
    const observe = startupCallback(source).getText(source)
    const start = observe.indexOf('const alertsByAccount =')
    const end = observe.indexOf('readBillingAccountScope = () =>', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const empty: AccountSubscriptionSelf = { billingPreference: 'subscription_first', activeSubscriptions: [], allSubscriptions: [] }
    const getSubscriptionSelf = vi.fn(async () => empty)
    const show = vi.fn()
    const context = {
      latestTrayBalance: null, latestTrayBalanceAt: null, latestTraySubscription: null,
      applicationTray: { updateSnapshot: vi.fn() }, uiShell: { activeUi: '1.0' },
      accounts: { getSiteId: () => 'solov' },
      accountService: {
        getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
        capabilities: { supportsUsage: false, supportsSubscriptions: true }, getSubscriptionSelf,
      },
      accountWork: createAccountWorkGate({ assertReady() {}, revision: () => 1 }),
      captureNotificationAccount, createBalanceAlerts, resolveUsableSubscription,
      BrowserWindow: { getFocusedWindow: () => null }, hostNotifier: () => show,
      runtimeLog: { exception: vi.fn() }, spendRecords: {},
      emptyRecord: { claim: vi.fn(async () => true), release: vi.fn(async () => {}) },
    }
    const script = ts.transpileModule(`${observe.slice(start, end)}\nobserveAccountBalance`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
    const read = vm.runInNewContext(script.outputText, context) as (balance: { quota: number; quotaPerUnit: number }) => void
    try {
      setNotificationAccount('xm:7', () => true)
      read({ quota: 0, quotaPerUnit: 500_000 })
      await new Promise(resolve => setImmediate(resolve))
      expect(show).toHaveBeenCalledExactlyOnceWith({ activity: 'balance', eventKey: expect.stringMatching(/^balance-empty:7:/) })
      expect(getSubscriptionSelf).toHaveBeenCalledOnce()
      expect(context.latestTraySubscription).toEqual(empty)
      expect(context.runtimeLog.exception).not.toHaveBeenCalled()
    } finally {
      setNotificationAccount(null)
    }
  })

  it('uses the same per-login notification scope at CLI launch and when consuming hook events', () => {
    const { source } = mainSource()
    const startup = startupCallback(source)
    const reads: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && ts.isCallExpression(node.parent.parent)) {
        const owner = node.parent.parent.expression.getText(source)
        const name = node.name.getText(source)
        if ((owner === 'createSystemService' && name === 'readCliNotificationScope')
          || (owner === 'createCliHookEventMonitor' && name === 'readNotificationScope')) reads.push(node.initializer.getText(source))
      }
      ts.forEachChild(node, visit)
    }
    visit(startup)
    expect(reads).toEqual(['currentCliNotificationScope', 'currentCliNotificationScope'])
    let busy = false
    try {
      setNotificationAccount('xm:7', () => !busy)
      const first = currentCliNotificationScope()
      expect(first).toMatch(/^[0-9a-f]{32}$/)
      busy = true
      expect(currentCliNotificationScope()).toBeNull()
      busy = false
      setNotificationAccount('xm:7', () => true)
      expect(currentCliNotificationScope()).toBe(first)
      setNotificationAccount('api:7', () => true)
      const other = currentCliNotificationScope()
      expect(other).not.toBe(first)
      setNotificationAccount(null)
      expect(currentCliNotificationScope()).toBeNull()
      setNotificationAccount('xm:7', () => true)
      expect([first, other, null]).not.toContain(currentCliNotificationScope())
    } finally {
      setNotificationAccount(null)
    }
  })

  it('binds restored accounts and drops balance and spend callbacks that outlive their owner', () => {
    // 从真正的启动代码取回调，避免引入 main.ts 启动 Electron。
    const { source } = mainSource()
    const lifecycle: string[] = []
    let sync = ''
    let notify = ''
    function visit(node: ts.Node): void {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'syncNotificationAccount') sync = node.getText(source)
      if (ts.isPropertyAssignment(node) && ts.isCallExpression(node.parent.parent)) {
        const owner = node.parent.parent.expression.getText(source)
        const name = node.name.getText(source)
        if (owner === 'createRealmAccountService' && node.initializer.getText(source).includes('syncNotificationAccount()')) lifecycle.push(name)
        if (owner === 'createBalanceAlerts' && name === 'notify') notify = node.initializer.getText(source)
      }
      ts.forEachChild(node, visit)
    }
    visit(startupCallback(source))
    let owner: string | null = 'xm:1'
    let busy = false
    const publish = vm.runInNewContext(ts.transpileModule(`${sync}\nsyncNotificationAccount`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
      readExternalClientAccountId: () => owner,
      setNotificationAccount,
      accounts: { assertReady() { if (busy) throw new Error('busy') } },
    }) as () => void
    try {
      publish()
      const account = captureNotificationAccount()
      expect(account).not.toBeNull()
      const show = vi.fn()
      const send = vm.runInNewContext(`(${notify})`, { account, hostNotifier: () => show }) as (kind: string, key: string) => void
      send('balance', 'before')
      busy = true
      send('balance', 'switching')
      expect(captureNotificationAccount()).toBeNull()
      busy = false
      publish()
      expect(captureNotificationAccount()).toBe(account)
      owner = 'api:1'
      publish()
      send('spend', 'late')
      expect(show.mock.calls).toEqual([[{ activity: 'balance', eventKey: 'before' }]])
      expect(captureNotificationAccount()?.isCurrent()).toBe(true)
      expect(lifecycle.sort()).toEqual(['onChanged', 'onTransitionSettled'])
    } finally {
      setNotificationAccount(null)
    }
  })

  it('never sends an IPC event to every open window', () => {
    // 画布跑第三方前端代码，支付窗口是支付商的网页：挨个窗口发，订单号、账号就送到了它们手边（#1069）。
    const broadcasts: string[] = []
    for (const file of mainWiringFiles()) {
      const { source } = parseWiringFile(file)
      function visit(node: ts.Node): void {
        if (ts.isForOfStatement(node) && /\bBrowserWindow\.getAllWindows\(\)/.test(node.expression.getText(source))
          && /\.send\(/.test(node.statement.getText(source))) {
          broadcasts.push(`${path.basename(file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(broadcasts).toEqual([])
  })

  it('delivers account, payment and update events to the main window only', () => {
    const sourceText = readMainWiringSource()
    const helpers: string[] = []
    for (const file of mainWiringFiles()) {
      const { source } = parseWiringFile(file)
      function visit(node: ts.Node): void {
        if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'sendToMainWindow' && node.initializer) {
          helpers.push(node.initializer.getText(source))
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(helpers).toHaveLength(1)
    expect(helpers[0]).toContain('managedMainWindow')
    expect(helpers[0]).not.toContain('getAllWindows')
    expect(sourceText.match(/sendToMainWindow\('onAccountSessionChanged', /g)).toHaveLength(2)
    expect(sourceText.match(/sendToMainWindow\('onAccountPaymentWindowTerminal', /g)).toHaveLength(1)
    expect(sourceText.match(/sendToMainWindow\('onUpdateState', /g)).toHaveLength(1)
    for (const event of ['onAccountSessionChanged', 'onAccountPaymentWindowTerminal', 'onUpdateState'] as const) {
      expect(sourceText).not.toContain(`ipcEventChannels.${event}`)
      expect(sourceText).not.toContain(`'${ipcEventChannels[event]}'`)
    }
  })

  it('brings the main window forward on a second launch, never a helper window that happens to come first', () => {
    // 群聊画预览图时有一扇藏着的窗口，双击图标把它当成主窗口就露出来了。
    const { source } = mainSource()
    const focus = moduleFunction(source, 'focusExistingWindow').getText(source)
    expect(focus).toContain('rendererReleases.has(')
    expect(focus).not.toContain('getAllWindows()[0]')
    expect(source.getFullText().match(/rendererReleases\.set\((.*?),/g)).toEqual(['rendererReleases.set(mainWindow.webContents,'])
  })

  it('wires macOS app switching to an explicit move to the menu bar', () => {
    const { source } = mainSource()
    const startup = startupCallback(source).getText(source)
    expect(startup).toContain("const menuBarRecovery = process.platform === 'darwin' ? createMenuBarRecovery(")
    expect(startup).toMatch(/onHiddenToTray: \(\) => \{\s*menuBarRecovery\?\.hidden\(\)/)
    expect(startup).toContain("app.on('did-become-active', menuBarRecovery.activated)")
    expect(startup).toContain("mainWindow.on('show', menuBarRecovery.reset)")
    expect(startup).toMatch(/prepareToQuit: async \(\) => \{\s*menuBarRecovery\?\.reset\(\)/)
  })

  it('recovers the main controls on desktop, tray, notification and display changes', () => {
    const { source } = mainSource()
    expect(moduleFunction(source, 'focusExistingWindow').getText(source)).toContain('revealMainWindow(window)')
    const startup = startupCallback(source).getText(source)
    expect(startup).toContain('onOpen: showMainWindow')
    expect(startup).toMatch(/const showMainWindow = \(\) => \{[^}]*revealMainWindow\(mainWindow\)/)
    expect(startup).toMatch(/focusMainWindow: \(\) => \{[^}]*revealMainWindow\(managedMainWindow\)/)
    expect(startup).toContain("screen.on('display-removed', onDisplaysChanged)")
    expect(startup).toContain("screen.on('display-metrics-changed', onDisplaysChanged)")
    expect(startup).toContain('recoverWindowPlacement(window, runtimeLog, systemService, window === mainWindow ? uiShell : undefined)')
    expect(moduleFunction(source, 'createWindow').getText(source)).toContain('watchMainWindowRecovery(window, () => recoverWindowPlacement(window, runtimeLog, systemService, uiShell))')
    expect(moduleFunction(source, 'recoverWindowPlacement').getText(source)).toContain('readUiScale: () => systemService.readStoredConfig().uiScale')
  })

  it('keeps the preferred normal bounds across cold starts while the display is smaller', () => {
    const { source } = mainSource()
    const create = moduleFunction(source, 'createWindow').getText(source)
    expect(create).toContain('rememberWindowFit(window, stored.windowState?.bounds, placement.bounds)')
    expect(create).toContain('bounds: preferredWindowBounds(window, window.getNormalBounds())')
  })

  it('routes startup and stream events through the same checked main window and queues navigation', () => {
    const source = readMainWiringSource()
    for (const event of [
      'onAntigravitySettingsFollowed', 'onExternalClientsChanged', 'onAccountVaultRecovered',
      'onAccountUsageChanged', 'onProxyBypassEnded', 'onRelayRouteChanged', 'onAiChatStream',
    ] as const) {
      expect(source).not.toContain(`ipcEventChannels.${event}`)
      expect(source).toContain(`sendToMainWindow('${event}',`)
    }
    expect(source).not.toContain('ipcEventChannels.onNavigate')
    expect(source).toContain("deliverToMainWindow('onNavigate', 'acceleration')")
    expect(source).toContain("sendToMainWindow('onAiChatStream', event, senderId)")
    expect(source).toContain("resolveTrustedMainWindow(managedMainWindow, urlPolicy, mainRendererRelease?.state === 'released', senderId)")
  })

  it('opens the macOS Settings menu command in the main window, brought to the front', () => {
    // 画布、付款窗口在前时按 ⌘, 以前发给了在前的那个窗口，没人接（#1210）。
    const { source } = mainSource()
    const callback = startupCallback(source)
    const menuHandlers: string[] = []
    const assignments: Array<{ value: string, owner: ts.Node | undefined }> = []
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'buildMacApplicationMenuTemplate') {
        menuHandlers.push(node.arguments[1]?.getText(source) ?? '')
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && node.left.getText(source) === 'navigateFromAppMenu') {
        assignments.push({ value: node.right.getText(source), owner: enclosingFunction(node) })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(menuHandlers).toEqual(['(target) => navigateFromAppMenu?.(target)'])
    // Assigned once, straight from the startup callback, so it is set by the time the main window exists.
    expect(assignments).toHaveLength(1)
    expect(assignments[0].owner).toBe(callback)
    // 界面缩在托盘里被关掉时，跳页先存着，重新加载好了再发（renderer-release.ts）。
    expect(assignments[0].value).toBe("(target) => { showMainWindow(); deliverToMainWindow('onNavigate', target) }")
  })

  it('hands the tray restore load result back to the release controller, so a failed load is retried on the next show', () => {
    // 11-18 复核 U05：缩到托盘关掉的界面重新加载失败时，这里原先只记一行日志、不交回去，
    // 控制器一直停在「正在重新加载」，再怎么叫出窗口都不再加载。
    const { source } = mainSource()
    const reloads: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'reload'
        && ts.isCallExpression(node.parent.parent) && node.parent.parent.expression.getText(source) === 'createRendererRelease') {
        reloads.push(node.initializer.getText(source))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(reloads).toEqual(['() => mainWindow.loadURL(resolveMainWindowUrl(systemService.readStoredConfig().theme, undefined, uiShell))'])
  })

  it('passes the macOS View zoom commands to the main window interface only while it is the focused window', () => {
    // 深查 TR-3：画布窗口在前时 ⌘- / ⌘= 不再把整个画布界面缩放；付款、开票窗口同样不管，跟 Windows 上一样。
    const { source } = mainSource()
    const callback = startupCallback(source)
    const menuHandlers: string[] = []
    const assignments: Array<{ value: string, owner: ts.Node | undefined }> = []
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'buildMacApplicationMenuTemplate') {
        menuHandlers.push(node.arguments[2]?.getText(source) ?? '')
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && node.left.getText(source) === 'uiScaleFromAppMenu') {
        assignments.push({ value: node.right.getText(source), owner: enclosingFunction(node) })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(menuHandlers).toEqual(['(shortcut, focusedWindow) => uiScaleFromAppMenu?.(shortcut, focusedWindow)'])
    expect(assignments).toHaveLength(1)
    expect(assignments[0].owner).toBe(callback)
    // 不叫出主窗口，也不经 deliverToMainWindow 存着补发：界面没开着时这一下就算了。
    for (const activeUi of ['1.0', 'classic']) {
      const mainWindow = {}
      const sendToMainWindow = vi.fn()
      const requestUiScale = vi.fn()
      const handle = vm.runInNewContext(assignments[0].value, {
        mainWindow, sendToMainWindow, uiShell: { activeUi }, uiServices: { requestUiScale },
      })
      for (const shortcut of ['larger', 'smaller', 'reset']) {
        handle(shortcut, undefined)
        handle(shortcut, {})
        handle(shortcut, mainWindow)
      }
      expect(requestUiScale.mock.calls).toEqual(activeUi === '1.0' ? [['larger'], ['smaller'], ['reset']] : [])
      expect(sendToMainWindow.mock.calls).toEqual(activeUi === 'classic'
        ? [['onUiScaleShortcut', 'larger'], ['onUiScaleShortcut', 'smaller'], ['onUiScaleShortcut', 'reset']]
        : [])
    }
  })
})

// What a step runs, one entry per statement, whitespace and a trailing `;`
// dropped: a concise arrow body counts as one statement, and statements inside
// an `if` or a loop count on their own (callbacks handed to something else are
// left whole).
function stepStatements(source: ts.SourceFile, step: ts.Expression): string[] {
  function text(node: ts.Node): string {
    return node.getText(source).replace(/\s+/g, ' ').replace(/;$/, '')
  }
  if (!ts.isArrowFunction(step) && !ts.isFunctionExpression(step)) return [text(step)]
  if (!ts.isBlock(step.body)) return [text(step.body)]
  const found: string[] = []
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return
    if (ts.isExpressionStatement(node)) {
      found.push(text(node))
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(step.body, visit)
  return found
}

// Every `quitCleanup.add` in main.ts with what a reader needs to check its place:
// the function it runs in and the `if` it sits behind, if any.
function quitCleanupSteps() {
  const { source } = mainSource()
  const steps: Array<{ name: string, body: string, statements: string[], owner: ts.Node | undefined, guard: string | null }> = []
  function enclosingGuard(node: ts.Node): string | null {
    for (let child = node, parent = node.parent; parent && !ts.isFunctionLike(parent); child = parent, parent = parent.parent) {
      if (ts.isIfStatement(parent) && parent.thenStatement === child) return parent.expression.getText(source)
    }
    return null
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'quitCleanup.add') {
      const [name, step] = node.arguments
      if (!name || !ts.isStringLiteral(name) || !step) throw new Error(`quitCleanup.add needs a literal name: ${node.getText(source)}`)
      steps.push({ name: name.text, body: step.getText(source), statements: stepStatements(source, step), owner: enclosingFunction(node), guard: enclosingGuard(node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return steps
}

describe('main process Claude Desktop startup', () => {
  it('waits for the model repair and sets the notice flag before opening the first window', () => {
    // 界面启动时只读一次窗口能力。修复还在写记录时就开窗，后来才置位的提醒就漏了。
    const { source } = mainSource()
    const callback = startupCallback(source)
    const steps: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && enclosingFunction(node) === callback) {
        const callee = node.expression.getText(source)
        if (callee === 'runClaudeDesktopModelRepair' && ts.isAwaitExpression(node.parent)) steps.push('await repair')
        if (callee === 'createWindow') steps.push('open window')
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && node.left.getText(source) === 'claudeDesktopRepaired' && enclosingFunction(node) === callback) steps.push('set flag')
      ts.forEachChild(node, visit)
    }
    visit(callback)
    expect(steps).toEqual(['await repair', 'set flag', 'open window'])
  })

  // yoyo 2026-12-14「只停开机那条」：开机没人点就拿客户的密钥一个个试型号，会悄悄扣钱。
  // 型号菜单照旧在客户保存配置时试过再写；工作区预放不发模型请求，照旧开机后做。
  it('never tries Claude Desktop models with a live request on startup', () => {
    const wiring = readMainWiringSource()
    expect(wiring).not.toMatch(/\btopUpClaudeDesktopModels\b/)
    expect(wiring).toMatch(/\bseedClaudeDesktopWorkspace\b/)
  })

  // 0.2.27 复查 L1：开机只读型号列表核一次（核的那一步不发消息，见 external-client-service.test.ts），首页才知道该不该提示。
  it('checks the Claude Desktop model menu against the model list on startup', () => {
    expect(readMainWiringSource()).toMatch(/\bcheckClaudeDesktopModels\b/)
  })
})

describe('main process config rewrite log', () => {
  // D78：配置原来不是 UTF-8、写回后成了乱码，只记运行日志。要在运行日志建好后、头一次写配置之前接上，晚了就漏记。
  it('hands not-UTF-8 config rewrites to the runtime log before any service can write a config', () => {
    const { sourceText } = mainSource()
    expect(sourceText.match(/attachNotUtf8ConfigRewriteLog\(/g)).toHaveLength(1)
    const attached = sourceText.indexOf('attachNotUtf8ConfigRewriteLog(')
    expect(attached).toBeGreaterThan(sourceText.indexOf('new RuntimeLogStore('))
    expect(attached).toBeLessThan(sourceText.indexOf('createSystemService('))
    expect(sourceText.slice(attached, attached + 200)).toContain("runtimeLog.log('warn', 'config', 'config.not-utf8-rewritten'")
  })
})

describe('main process quit cleanup', () => {
  it('connects route recovery and online resume to the active usage reporter', () => {
    const { sourceText } = mainSource()
    const start = sourceText.indexOf('= startToolRouteFollowing(')
    const routes = sourceText.slice(start, sourceText.indexOf('const storedSettings =', start))
    expect(routes).toMatch(/onOnline:[^}]*retryUsageStats\?\.\(\)/)
    expect(sourceText).toContain('retryUsageStats = usageStats.onOnline')
  })

  it('starts fatal delivery at once but waits for the pending detail receipt within the same exit deadline', async () => {
    const { sourceText } = mainSource()
    const handler = sourceText.slice(sourceText.indexOf('const onUnexpectedException ='), sourceText.indexOf("process.on('uncaughtException', onUnexpectedException)"))
    const settle = handler.slice(handler.indexOf('const settle ='), handler.indexOf('void Promise.race('))
    expect(handler).toContain('Promise.race([settle, new Promise((resolve) => { setTimeout(resolve, 3_000)')
    let saved!: () => void
    const writing = new Promise<void>(resolve => { saved = resolve })
    const flush = vi.fn(async () => {})
    const stopChatForQuit = vi.fn(async (_reason: string) => {})
    const exited = vi.fn()
    const idle = () => Promise.resolve()
    const cleanup: Promise<void> = vm.runInNewContext(settle + '\nsettle', {
      crashReporter: { flush }, usageStats: { idle: () => writing },
      stopChatForQuit, acceleration: null, chatHistoryStore: { idle }, videoStudioProjectStore: { idle },
      mainWindow: { isDestroyed: () => true }, runtimeLog: { idle },
    })
    const exit = cleanup.then(exited)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(flush).toHaveBeenCalledOnce()
    expect(stopChatForQuit).toHaveBeenCalledExactlyOnceWith('crash')
    expect(exited).not.toHaveBeenCalled()
    saved()
    await exit
    expect(exited).toHaveBeenCalledOnce()
  })

  it('hangs the whole quit cleanup on a single will-quit listener', () => {
    const { sourceText } = mainSource()
    expect(sourceText.match(/['"`]will-quit['"`]/g)).toHaveLength(1)
    const { source } = mainSource()
    const listeners: string[][] = []
    function visit(node: ts.Node): void {
      const [event, listener] = ts.isCallExpression(node) ? node.arguments : []
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'app.once' && event && ts.isStringLiteral(event)
        && event.text === 'will-quit' && listener) listeners.push(stepStatements(source, listener))
      ts.forEachChild(node, visit)
    }
    visit(source)
    // 运行日志先改成当场写，再跑清理：清理里哪一步失败、「即将退出」那一条才落得了盘（#1335 第 3 条）。
    expect(listeners).toEqual([['runtimeLog.writeSynchronouslyFromNowOn()', 'quitCleanup.run()']])
  })

  it('registers the steps in the order the separate will-quit listeners used to run', () => {
    const steps = quitCleanupSteps()
    expect(steps.map((step) => step.name)).toEqual([
      // 匿名使用统计最先停：后面那些步骤退出时报的错、窗口没响应都不该再记。
      'usage-stats',
      'canvas-file-inbox',
      'acceleration-power',
      'ui-recovery',
      'cli-hook-events',
      'keep-awake',
      'routes',
      'acceleration-notices',
      'acceleration',
      'acceleration-host',
      'runtime-log-hooks',
      'updates-and-notifications',
      'ipc',
      'codex-remote',
      'business-services',
      'asset-protocol-and-windows',
      'updater',
      'display-watch',
      'update-install-prompt',
      'menu-bar-recovery',
      'renderer-release',
      'power-off-watch',
      'unexpected-exit-flag',
      'unexpected-exit-handler',
      'window-lifecycle-and-tray',
    ])
    // Source order is run order only while every step is registered straight
    // from the startup callback, never from a callback that fires later.
    const owner = startupCallback(mainSource().source).getStart()
    for (const step of steps) expect(step.owner?.getStart()).toBe(owner)
  })

  it('runs exactly the teardown each step is meant to run', () => {
    // 上面只钉了步骤名和先后，步骤里删掉一句（比如 relayRouteController.dispose()）测试照过，退出时就有计时器
    // 或线路控制器没停（#1335 第 1 条）。改了哪一步要做的事，在这里跟着改。
    const statements = Object.fromEntries(quitCleanupSteps().map((step) => [step.name, step.statements]))
    expect(statements).toEqual({
      'usage-stats': [
        "app.off('browser-window-focus', resumeStallMonitor)",
        "app.off('browser-window-blur', pauseStallMonitor)",
        'mainStallMonitor.stop()',
        'mainHangWatchdog.stop()',
        'detachPrivacyListener()',
        'usageStats.stop()',
        'retryUsageStats = undefined',
        'noteUsageEvent = null',
        'clientVersionReporter?.stop()',
        'noteAccountChangedForVersionReport = null',
      ],
      'canvas-file-inbox': ['canvasProjectFileInbox.dispose()'],
      'acceleration-power': ["powerMonitor.off('suspend', onSuspend)", "powerMonitor.off('resume', onResume)", "powerMonitor.off('resume', onUiResume)"],
      'ui-recovery': ['uiRecovery?.dispose()'],
      'cli-hook-events': ['cliHookEvents.dispose()'],
      'keep-awake': [
        'cliKeepAwake.dispose()',
        'unsubscribeInstallKeepAwakeQueue()',
        'unsubscribeInstallKeepAwakeUpdate()',
        'installKeepAwake.dispose()',
        'codexRemoteKeepAwake.dispose()',
      ],
      routes: [
        'codexPayloadWatch.dispose()',
        'unsubscribeRelayRoute()',
        'unsubscribeToolRoutes()',
        'systemService.disposeToolRoutes?.()',
        'relayRouteController.dispose()',
        'toolRouteController.dispose()',
        "powerMonitor.off('resume', onRouteResume)",
        'clearInterval(routeOnlineTimer)',
      ],
      'acceleration-notices': ['accelerationExpiry?.dispose()', 'codexDesktopAcceleration.dispose()', 'claudeDesktopAcceleration.dispose()', 'accelerationInterruption?.dispose()'],
      acceleration: ["void acceleration?.dispose().catch((error) => runtimeLog.exception('network', 'acceleration.shutdown.failed', error))"],
      'acceleration-host': ['accelerationHosts.dispose()'],
      'runtime-log-hooks': [
        "runtimeLog.log('info', 'main', 'app.stopping', '应用主进程即将退出')",
        "process.off('uncaughtExceptionMonitor', onUncaughtException)",
        "process.off('unhandledRejection', onUnhandledRejection)",
      ],
      'updates-and-notifications': [
        'clearInterval(periodicUpdateTimer)',
        'serviceStatusMonitor?.dispose()',
        'accelerationNodes?.dispose()',
        'unsubscribeRemoteFeatures()',
        'unsubscribeDesktopNotifications()',
        'unsubscribeAutoUpdateInstall()',
        'desktopNotifications.dispose()',
      ],
      ipc: ['unregisterIpcHandlers()', 'uiServices?.dispose()'],
      'codex-remote': ['unsubscribeRemoteFeatureFollowers()', 'unsubscribeRemoteSystemLock()', 'codexRemote.dispose()'],
      'business-services': [
        'systemService.antigravity?.dispose()',
        'accountRestoreRetry.dispose()',
        'unsubscribeWorkbenchState()',
        "void orcaWorkbenchHost.dispose().catch((error) => runtimeLog.exception('workbench', 'workbench.shutdown.failed', error))",
        "void codexhostHost.dispose().catch((error) => runtimeLog.exception('codexhost', 'codexhost.shutdown.failed', error))",
        'business.chatService.dispose()',
        'business.imageService.cancelAll()',
        'business.canvasImageService.cancelAll()',
        'business.videoService.cancelAll()',
        'business.chatVideoService.cancelAll()',
        'business.canvasRuns.shutdown()',
      ],
      'asset-protocol-and-windows': ["protocol.unhandle('xingmang-asset')", 'paymentWindow.destroy()', 'invoicePortalWindow.destroy()', 'canvasController.dispose()'],
      updater: ['updaterService.dispose()'],
      'display-watch': [
        'clearTimeout(displayChangeTimer)',
        "screen.removeListener('display-removed', onDisplaysChanged)",
        "screen.removeListener('display-metrics-changed', onDisplaysChanged)",
      ],
      'update-install-prompt': ['unsubscribeUpdateInstallPrompt()', 'updateInstallPrompter.dispose()'],
      'menu-bar-recovery': [
        'menuBarRecovery.reset()',
        "mainWindow.off('show', menuBarRecovery.reset)",
        "app.off('did-become-active', menuBarRecovery.activated)",
        "app.off('did-resign-active', menuBarRecovery.deactivated)",
      ],
      'renderer-release': ['detachAppearanceListener()', 'releasedWatch.stop()', 'rendererRelease.dispose()', 'detachRendererDelivery(deliverWhenRendererReady)'],
      'power-off-watch': ["powerMonitor.off('shutdown', onPowerOff)"],
      'unexpected-exit-flag': ['appWillQuit = true'],
      'unexpected-exit-handler': ["process.off('uncaughtException', onUnexpectedException)"],
      'window-lifecycle-and-tray': ['lifecycle.dispose()', 'applicationTray?.dispose()'],
    })
  })

  it('hands every listener and interval a bootstrap module starts back to main.ts to undo', () => {
    // bootstrap/ 里挂的监听和计时器要把取消句柄交回 main.ts，在退出清理里撤掉；只挂不撤，退出时它们还在跑
    // （#1335 第 2 条）。真有不用撤的，写进 allowed（「文件 调用(句柄)」），旁边写明为什么。
    const allowed: string[] = []
    const listenerCall = /^(app|powerMonitor|process|screen|nativeTheme)\.(on|once|addListener)$/
    const cleanup = quitCleanupSteps().flatMap((step) => step.statements)
    const unhandled: string[] = []
    for (const file of mainWiringFiles()) {
      if (file.endsWith('main.ts') || file.endsWith('lifecycle.ts')) continue
      const { source } = parseWiringFile(file)
      // The names a function hands back as `return { a, b }`.
      function returnedNames(owner: ts.Node | undefined): Set<string> {
        const names = new Set<string>()
        function visit(node: ts.Node): void {
          if (ts.isReturnStatement(node) && enclosingFunction(node) === owner && node.expression && ts.isObjectLiteralExpression(node.expression)) {
            for (const property of node.expression.properties) {
              if (ts.isShorthandPropertyAssignment(property)) names.add(property.name.text)
            }
          }
          ts.forEachChild(node, visit)
        }
        if (owner) visit(owner)
        return names
      }
      function visit(node: ts.Node): void {
        const callee = ts.isCallExpression(node) ? node.expression.getText(source) : ''
        const listener = callee.match(listenerCall)
        if (ts.isCallExpression(node) && (callee === 'setInterval' || listener)) {
          const [event, callback] = node.arguments
          const handle = listener
            ? (callback && ts.isIdentifier(callback) ? callback.text : null)
            : (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : null)
          const undo = handle === null ? [] : listener
            ? [`${listener[1]}.off(${event?.getText(source)}, ${handle})`, `${listener[1]}.removeListener(${event?.getText(source)}, ${handle})`]
            : [`clearInterval(${handle})`]
          const handedBack = handle !== null && returnedNames(enclosingFunction(node)).has(handle)
          const undone = cleanup.some((statement) => undo.includes(statement))
          const name = `${path.basename(file)} ${callee}(${handle ?? '…'})`
          if (!(handedBack && undone) && !allowed.includes(name)) {
            unhandled.push(`${name} at line ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(unhandled).toEqual([])
  })

  it('leaves registering cleanup steps to main.ts', () => {
    // 拆到 bootstrap/ 的启动步骤把要收拾的东西交回 main.ts 登记：登记都在一处，上面钉的先后才是退出时的先后。
    for (const file of mainWiringFiles()) {
      if (file.endsWith('main.ts') || file.endsWith('lifecycle.ts')) continue
      const { sourceText } = parseWiringFile(file)
      expect({ file: path.basename(file), registers: /quitCleanup|['"`]will-quit['"`]/.test(sourceText) }).toEqual({ file: path.basename(file), registers: false })
    }
  })

  it('keeps the steps that only exist on some machines behind the same guards', () => {
    // 睡眠唤醒以前只在有加速宿主时才挂；宿主现在等加速文件读完才建（不挡建窗口），所以监听一直挂着，
    // 没有宿主时监听里什么都不做。
    const guards = Object.fromEntries(quitCleanupSteps().map((step) => [step.name, step.guard]))
    expect(guards['power-off-watch']).toBe("process.platform === 'darwin'")
    expect(guards['menu-bar-recovery']).toBe('menuBarRecovery')
    for (const [name, guard] of Object.entries(guards)) {
      if (name !== 'power-off-watch' && name !== 'menu-bar-recovery') expect({ name, guard }).toEqual({ name, guard: null })
    }
    const { sourceText } = mainSource()
    // 网络加速 2026-10-30 下线以后，没有加速的平台（现在是全部）睡眠唤醒也什么都不做。
    expect(sourceText).toContain('const onSuspend = () => { if (developmentAcceleration && accelerationOffered) accelerationPower.suspended() }')
    expect(sourceText).toContain('const onResume = () => { if (developmentAcceleration && accelerationOffered) accelerationPower.resumed() }')
  })

  it('disconnects acceleration after its notices, then lets the worker go exactly once', () => {
    // 先停提醒，再叫加速服务断开，再放掉独立加速进程：后两步都是发出去就走、不等对方做完，这里钉的是发出去的
    // 先后和整个退出只放一次。独立加速进程被放掉后自己还原系统代理，失败按次数上限重试（#1265）。
    const steps = quitCleanupSteps()
    const names = steps.map((step) => step.name)
    expect(names.indexOf('acceleration-notices')).toBeLessThan(names.indexOf('acceleration'))
    expect(names.indexOf('acceleration')).toBeLessThan(names.indexOf('acceleration-host'))
    const bodies = Object.fromEntries(steps.map((step) => [step.name, step.body]))
    expect(bodies.acceleration).toContain("void acceleration?.dispose().catch((error) => runtimeLog.exception('network', 'acceleration.shutdown.failed', error))")
    // 退出时加速文件还没读完的，读完建出来的宿主也要放掉；一次都没用到的不为它去读文件。这两样都归
    // createAccelerationHostLoader 的 dispose（bootstrap/acceleration.test.ts 钉住），这里只许叫它一次。
    expect(bodies['acceleration-host']).toContain('accelerationHosts.dispose()')
    const all = steps.map((step) => step.body).join('\n')
    expect(all.match(/(?<![\w.])acceleration\?\.dispose\(\)/g)).toHaveLength(1)
    expect(all.match(/accelerationHosts\.dispose\(\)/g)).toHaveLength(1)
    expect(all).not.toMatch(/developmentAcceleration\?\.dispose\(\)/)
  })
})

describe('main process launch install', () => {
  function variableInitializer(name: string): string {
    const { source } = mainSource()
    const found: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === name && node.initializer) found.push(node.initializer.getText(source))
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(found).toHaveLength(1)
    return found[0]
  }

  it('looks at the same work before deciding and again right before installing', () => {
    // 打开时装会把软件关掉重开（O07）：决定装之前、预告完真去装之前，都要看重启装更新前要问的那几样（D10）和付款窗口。
    const { source } = mainSource()
    const working: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['decideLaunchInstall', 'shouldStillInstallAtLaunch'].includes(node.expression.text)) {
        const [argument] = node.arguments
        if (argument && ts.isObjectLiteralExpression(argument)) {
          for (const property of argument.properties) {
            if (ts.isPropertyAssignment(property) && property.name.getText(source) === 'working') {
              working.push(`${node.expression.text}: ${property.initializer.getText(source)}`)
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(working.sort()).toEqual([
      'decideLaunchInstall: launchInstallWork().length > 0',
      'shouldStillInstallAtLaunch: launchInstallWork().length > 0',
    ])
    const launchWork = variableInitializer('launchInstallWork')
    expect(launchWork).toContain('runningRestartWork()')
    expect(launchWork).toContain('paymentWindow.isOpen()')
    expect(launchWork).toContain('uiServices?.activeWork()')
    // 重启装更新前那一问读的也是这一份，两边说的「在忙」不会走样。
    expect(variableInitializer('unfinishedRestartWork')).toContain('buildUnfinishedRestartWorkPrompt(runningRestartWork(), workLostOnQuit())')
    // 下次打开会接着做的不算进「会停下」，其余几处读的都是这一份（X-134）。
    expect(variableInitializer('workLostOnQuit')).toContain('stoppedByQuit(uiServices?.activeWork() ?? [])')
  })

  it('stops a pending launch install during quit cleanup before waiting on other work', () => {
    const lifecycle = variableInitializer('lifecycle')
    const cleanup = lifecycle.slice(lifecycle.indexOf('prepareToQuit:'), lifecycle.indexOf('flushWindowState:'))
    expect(cleanup).toContain('await Promise.all([stopLaunchInstall(),')
    expect(lifecycle).toContain("if (snapshot.launchInstallNotice || !resolveInstallableUpdateOnQuit(snapshot)) return 'quit'")
  })

  it('holds Windows shutdown for an already spawned worker even before its first session opens', () => {
    const lifecycle = variableInitializer('lifecycle')
    const body = lifecycle.slice(lifecycle.indexOf('needsShutdownCleanup:'), lifecycle.indexOf('onUpdateQuitAborted:'))
    const host = { status: 'ready', pid: 123, activeSessions: [] }
    const needsCleanup = vm.runInNewContext(`({${body}}).needsShutdownCleanup`, {
      acceleration: null, codexhostHost: { getState: () => host }, hasNativeChatProcesses: () => false,
    }) as () => boolean
    expect(needsCleanup()).toBe(true)
    Object.assign(host, { status: 'idle', pid: null })
    expect(needsCleanup()).toBe(false)
  })

  it('takes back the attempt before clearing the notice when it backs off after the notice', () => {
    // 跳框看到预告卡收了就会再看这一版算不算打开时装接手的：要先撤「试过了」，它才会等聊天、画布做完接着问。
    const start = variableInitializer('startLaunchInstall')
    const backOff = start.slice(start.indexOf('if (!stillInstallable()) {\n'))
    const undo = backOff.indexOf('undoLaunchInstallAttempt(pendingUpdateRecord, attempt)')
    expect(undo).toBeGreaterThan(0)
    expect(undo).toBeLessThan(backOff.indexOf('updaterService.setLaunchInstallNotice(null)'))
    expect(backOff.indexOf('updaterService.setLaunchInstallNotice(null)')).toBeLessThan(backOff.indexOf('updaterService.install({'))
  })
})

describe('opening the main window during a background launch install', () => {
  const { sourceText } = mainSource()
  const source = [
    sourceText.slice(sourceText.indexOf('const dropBackgroundInstall ='), sourceText.indexOf('const installUnattended =')),
    sourceText.slice(sourceText.indexOf('let launchInstallAwaitingWindow:'), sourceText.indexOf('const considerLaunchInstall =')),
  ].join('\n')
  const program = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

  it.each(['show', 'show and cancel', 'stay hidden'])('persists the right restart state after verification: %s', async (action) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-launch-install-'))
    const filePath = path.join(directory, 'pending-update.json')
    const store = createPendingUpdateStore({ filePath })
    const restart = () => createPendingUpdateStore({ filePath }).read()
    const version = '0.2.28'
    const original = { downloadedVersion: version, attemptedVersion: '0.2.25', quitAttemptedVersion: null, backgroundInstall: null }
    const snapshot: UpdateSnapshot = {
      phase: 'downloaded', currentVersion: '0.2.27', availableVersion: version, downloadId: 1,
      releaseName: null, releaseNotesText: null, checkedAt: null, progress: null, error: null, development: false,
    }
    const install = vi.fn((attempt: { beforeHandoff(): void, cancelled(): void }) => attempt)
    const error = vi.fn()
    const writes: Promise<void>[] = []
    const context = vm.createContext({
      version, pendingUpdateRecord: { ...original }, process: { platform: 'darwin' },
      pendingUpdateStore: { ...store, write(record: PendingUpdateRecord) {
        const saved = store.write(record)
        writes.push(saved)
        return saved
      } },
      lifecycle: {}, shouldStillInstallAtLaunch, undoLaunchInstallAttempt, mainWindowShown: false,
      launchInstallWork: () => [], acceleration: null, runtimeLog: { log: vi.fn(), exception: error },
      systemService: { inspectInstallationQueue: () => null }, resolveInterruptibleInstallTask: () => null,
      updaterService: { getState: () => snapshot, autoUpdateEnabled: () => true, install, setLaunchInstallNotice: vi.fn() },
    })
    try {
      await store.write(original)
      vm.runInContext(program, context)
      await vm.runInContext("startLaunchInstall(version, 'background'); launchInstallWrite", context)
      expect(install).toHaveBeenCalledOnce()
      const [attempt] = install.mock.calls[0]
      expect(restart()).toEqual(original)
      if (action !== 'stay hidden') vm.runInContext('mainWindowShown = true; dropBackgroundInstall()', context)
      if (action === 'show and cancel') {
        attempt.cancelled()
        await Promise.all(writes)
        expect(restart()).toEqual(original)
        expect(resolvePreviousAutoInstallFailure(version, snapshot.currentVersion, restart())).toBeNull()
        expect(decideLaunchInstall({
          snapshot, recordAtLaunch: restart(), elapsedSinceLaunchMs: 500, autoUpdate: true, busy: false, working: false,
        })).toBe(version)
      } else {
        attempt.beforeHandoff()
        expect(restart().attemptedVersion).toBe(version)
        expect(isRelaunchAfterBackgroundInstall(restart(), Date.now())).toBe(action === 'stay hidden')
      }
      expect(error).not.toHaveBeenCalled()
    } finally {
      await Promise.allSettled(writes)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('quitting during the launch install notice', () => {
  // main.ts 一加载就启动 Electron。只执行它的启动安装闭包，倒计时和写盘分别由用例放行。
  const { sourceText } = mainSource()
  const source = sourceText.slice(sourceText.indexOf('let launchInstallAwaitingWindow:'), sourceText.indexOf('const considerLaunchInstall ='))
  const program = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const version = '0.2.28'
  const original = { downloadedVersion: version, attemptedVersion: '0.2.25', quitAttemptedVersion: null, backgroundInstall: null }

  async function fixture(waitForWrite?: Promise<void>, options: {
    closeCanvas?: () => Promise<boolean>
    remember?: () => Promise<void>
    waitForUndo?: Promise<void>
    cleanupFails?: boolean
  } = {}) {
    const snapshot: UpdateSnapshot = {
      phase: 'downloaded', currentVersion: '0.2.27', availableVersion: version, downloadId: 1,
      releaseName: null, releaseNotesText: null, checkedAt: null, progress: null, error: null, development: false,
    }
    let saved: PendingUpdateRecord = { ...original }
    const write = vi.fn(async (record: PendingUpdateRecord, stage = false) => {
      await (record.attemptedVersion === version ? waitForWrite : options.waitForUndo)
      const commit = () => { saved = { ...record } }
      if (!stage) commit()
      return commit
    })
    const install = vi.fn((automatic?: { beforeHandoff(): void }) => {
      automatic?.beforeHandoff()
      return saved.attemptedVersion
    })
    const quit = vi.fn()
    const error = vi.fn()
    const lifecycle = createWindowLifecycle({
      readPreference: () => options.remember ? 'ask' : 'quit', trayAvailable: () => true,
      requestCloseDecision: async () => ({ decision: 'quit' as const, remember: true }),
      closeCanvas: options.closeCanvas, rememberCloseBehavior: options.remember,
      confirmQuit: () => selectQuitUpdate(() => snapshot) ? 'install-update' : 'quit',
      installDownloadedUpdate: () => { install() },
      prepareToQuit: async () => {
        const pending = vm.runInContext('stopLaunchInstall()', context)
        if (options.cleanupFails) throw new Error('workbench cleanup failed')
        await pending
      },
      flushWindowState: async () => {}, show: vi.fn(), hide: vi.fn(), quit, onError: error,
    })
    const context = vm.createContext({
      lifecycle, LAUNCH_INSTALL_NOTICE_MS, shouldStillInstallAtLaunch, undoLaunchInstallAttempt, buildAutoInstallNotice, isRollbackInstall,
      launchInstallWork: () => [], mainWindowShown: true, acceleration: null, dropBackgroundInstall: vi.fn(),
      process: { platform: 'win32' }, systemService: { inspectInstallationQueue: () => null }, resolveInterruptibleInstallTask: () => null,
      windowsCliExecution: {}, desktopNotifications: { announce: vi.fn() }, runtimeLog: { log: vi.fn(), exception: error },
      pendingUpdateRecord: { ...saved }, pendingUpdateStore: { write, stageAttempt: (record: PendingUpdateRecord) => write(record, true) }, version, setTimeout,
      updaterService: {
        getState: () => ({ ...snapshot }), autoUpdateEnabled: () => true, install,
        setLaunchInstallNotice(notice: LaunchInstallNotice | null) {
          snapshot.launchInstallNotice = notice
          snapshot.installHandoffLocked = Boolean(notice)
        },
      },
    })
    vm.runInContext(program, context)
    vm.runInContext("startLaunchInstall(version, 'notice')", context)
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshot.launchInstallNotice?.version).toBe(version)
    return { snapshot, write, install, quit, error, lifecycle, read: () => saved }
  }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it.each(['requestQuit', 'requestClose'] as const)('allows the next launch to install after %s during the countdown', async (action) => {
    const { lifecycle, snapshot, write, install, quit, read, error } = await fixture()
    await vi.advanceTimersByTimeAsync(500)
    expect(await lifecycle[action]()).toBe('quit-requested')
    expect(quit).toHaveBeenCalledOnce()
    // 即使退出收尾拖到了倒计时之后，也不能再补记或启动安装器。
    await vi.advanceTimersByTimeAsync(LAUNCH_INSTALL_NOTICE_MS)
    expect(write).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
    expect(read()).toEqual(original)
    expect(resolvePreviousAutoInstallFailure(version, snapshot.currentVersion, read())).toBeNull()
    expect(decideLaunchInstall({
      snapshot: { ...snapshot, launchInstallNotice: null, installHandoffLocked: false },
      recordAtLaunch: read(), elapsedSinceLaunchMs: 500, autoUpdate: true, busy: false, working: false,
    })).toBe(version)
    expect(error).not.toHaveBeenCalled()
  })

  it('waits for the notice and the durable attempt before handing off once', async () => {
    const { write, install, error } = await fixture()
    await vi.advanceTimersByTimeAsync(LAUNCH_INSTALL_NOTICE_MS - 1)
    expect(write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(write).toHaveBeenCalledOnce()
    expect(install).toHaveBeenCalledOnce()
    expect(install).toHaveReturnedWith(version)
    expect(error).not.toHaveBeenCalled()
  })

  it.each(['requestQuit', 'requestClose', 'remember'] as const)('lets %s finish across the end of the notice without racing the installer', async (action) => {
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
    const { lifecycle, snapshot, install, quit, read, error } = await fixture(undefined, action === 'remember'
      ? { remember: () => delay(280) }
      : { closeCanvas: async () => { await delay(410); return true } })
    await vi.advanceTimersByTimeAsync(LAUNCH_INSTALL_NOTICE_MS - 220)
    const closing = lifecycle[action === 'remember' ? 'requestClose' : action]()
    await vi.advanceTimersByTimeAsync(420)
    expect(await closing).toBe('quit-requested')
    expect(install).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledOnce()
    expect(read()).toEqual(original)
    expect(resolvePreviousAutoInstallFailure(version, snapshot.currentVersion, read())).toBeNull()
    expect(error).not.toHaveBeenCalled()
  })

  it('resumes the same notice only after a close was cancelled', async () => {
    let stay!: () => void
    const { lifecycle, install, quit, read } = await fixture(undefined, {
      closeCanvas: () => new Promise<boolean>((resolve) => { stay = () => resolve(false) }),
    })
    await vi.advanceTimersByTimeAsync(LAUNCH_INSTALL_NOTICE_MS - 220)
    const closing = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(420)
    expect(install).not.toHaveBeenCalled()
    expect(read()).toEqual(original)
    stay()
    expect(await closing).toBe('cancelled')
    await vi.advanceTimersByTimeAsync(0)
    expect(install).toHaveBeenCalledOnce()
    expect(install).toHaveReturnedWith(version)
    expect(quit).not.toHaveBeenCalled()
  })

  it.each([false, true])('keeps a restart clean when undo is still blocked and cleanup failure is %s', async (cleanupFails) => {
    let release!: () => void
    const { lifecycle, snapshot, install, quit, read, write } = await fixture(
      new Promise<void>((resolve) => { release = resolve }),
      { waitForUndo: new Promise<void>(() => {}), cleanupFails },
    )
    await vi.advanceTimersByTimeAsync(LAUNCH_INSTALL_NOTICE_MS)
    expect(write).toHaveBeenCalledOnce()
    const closing = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(0)
    release()
    await vi.advanceTimersByTimeAsync(2_001)
    expect(await closing).toBe('quit-requested')
    expect(quit).toHaveBeenCalledOnce()
    expect(install).not.toHaveBeenCalled()
    expect(resolvePreviousAutoInstallFailure(version, snapshot.currentVersion, read())).toBeNull()
    expect(read()).toEqual(original)
  })

  it('waits for the pending write and restores the previous attempt if quitting while saving', async () => {
    let release!: () => void
    const { lifecycle, write, install, quit, read, error } = await fixture(new Promise<void>((resolve) => { release = resolve }))
    await vi.advanceTimersByTimeAsync(LAUNCH_INSTALL_NOTICE_MS)
    expect(write).toHaveBeenCalledOnce()
    const quitting = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(0)
    expect(quit).not.toHaveBeenCalled()
    release()
    expect(await quitting).toBe('quit-requested')
    expect(write).toHaveBeenCalledTimes(2)
    expect(read()).toEqual(original)
    expect(install).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })
})

describe('main process update install handoff', () => {
  it('pins the quit offer before the notice or dialog and verifies it again after cleanup', () => {
    const { sourceText } = mainSource()
    const quit = sourceText.slice(sourceText.indexOf('confirmQuit: async () => {'), sourceText.indexOf('onShutdownQuit: undoInterruptedQuitInstall'))
    const selected = quit.indexOf('const update = selectQuitUpdate(')
    const notice = quit.indexOf('desktopNotifications.announce(')
    const record = quit.indexOf('await saveQuitInstallRecord(')
    const dialog = quit.indexOf('await dialog.showMessageBox(')
    const handoff = quit.indexOf('installDownloadedUpdate: () => {')
    expect(selected).toBeGreaterThan(0)
    expect(notice).toBeGreaterThan(selected)
    expect(dialog).toBeGreaterThan(selected)
    expect(quit.slice(notice, record)).toContain('if (!update.isCurrent())')
    expect(quit.slice(record, dialog)).toContain('confirmedQuitUpdate = update')
    expect(quit.slice(dialog, handoff)).toContain('confirmedQuitUpdate = update')
    const dispatch = quit.indexOf('updaterService.install({', handoff)
    expect(dispatch).toBeGreaterThan(handoff)
    expect(quit.slice(handoff, dispatch)).toContain('if (!confirmedQuitUpdate?.isCurrent()) return undoInterruptedQuitInstall()')
    expect(quit.indexOf('updaterService.install()', handoff)).toBeGreaterThan(dispatch)
  })

  it('routes both manual install actions through the same confirmation of the selected download', () => {
    const { source } = mainSource()
    const actions: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && ['installNow', 'onInstallUpdate'].includes(node.name.getText(source))) {
        actions.push(node.initializer.getText(source))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(actions).toEqual(['installSelectedUpdate', 'installSelectedUpdate'])
    expect(source.getText()).toContain('await installAfterConfirmation(updaterService, confirmUpdateInstall)')
  })

  // The object main.ts hands the updater as its quit handoff, keyed by property name.
  function updateQuitHandoff(): Record<string, string> {
    const { source } = mainSource()
    const handoffs: Array<Record<string, string>> = []
    function visit(node: ts.Node): void {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && node.left.getText(source) === 'updateQuitHandoff' && ts.isObjectLiteralExpression(node.right)) {
        const properties: Record<string, string> = {}
        for (const property of node.right.properties) {
          if (ts.isPropertyAssignment(property)) properties[property.name.getText(source)] = property.initializer.getText(source)
        }
        handoffs.push(properties)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(handoffs).toHaveLength(1)
    return handoffs[0]
  }

  it('reuses unfinished host cleanup for an immediate retry', () => {
    const { prepare } = updateQuitHandoff()
    const reuse = prepare.indexOf('if (preparingUpdateQuit) return preparingUpdateQuit')
    expect(reuse).toBeGreaterThan(0)
    expect(prepare.indexOf('lifecycle.prepareUpdateQuit()')).toBeGreaterThan(reuse)
    expect(prepare.indexOf('preparingUpdateQuit = undefined')).toBeGreaterThan(prepare.indexOf('canvasController.suspendForQuit()'))
  })

  it('closes the canvas for the installer without tearing it down, and lets it open again when the installer never starts', () => {
    // 更新安装前把画布拆掉（dispose），安装程序没起来时星芒还开着，画布却再也打不开，只能重启星芒（11-18 复核 U02）。
    const handoff = updateQuitHandoff()
    expect(handoff.prepare).toContain('canvasController.suspendForQuit()')
    expect(handoff.prepare).not.toContain('canvasController.dispose()')
    expect(handoff.abort).toContain('canvasController.resumeAfterAbortedQuit()')
  })

  it('suspends account retries and file previews until an installer quit is either aborted or final', () => {
    const { sourceText } = mainSource()
    const lifecycle = sourceText.slice(sourceText.indexOf('const lifecycle = createWindowLifecycle('), sourceText.indexOf('lifecycle.attach(mainWindow, app)'))
    // Both failed updates and failed Mac uninstalls use this lifecycle callback.
    const aborted = lifecycle.match(/onUpdateQuitAborted: \(\) => \{([^}]*)\}/)?.[1]
    const prepare = lifecycle.slice(lifecycle.indexOf('prepareToQuit:'), lifecycle.indexOf('flushWindowState:'))
    expect(prepare).toContain('createAccountClient.suspendForQuit()')
    expect(aborted).toContain('createAccountClient.resumeAfterAbortedQuit()')
    for (const service of ['canvasProjectFileInbox', 'accountRestoreRetry']) {
      expect(prepare).toContain(service + '.suspendForQuit()')
      expect(aborted).toContain(service + '.resumeAfterAbortedQuit()')
      expect(lifecycle).not.toContain(service + '.dispose()')
    }
  })
})

describe('main process account switch', () => {
  // The quiesce callbacks main.ts hands the account service, as source text.
  function quiesceBodies(): string[] {
    const { source } = mainSource()
    const bodies: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'quiesce') bodies.push(node.initializer.getText(source))
      ts.forEachChild(node, visit)
    }
    visit(source)
    return bodies
  }

  it('gives up on a pending canvas close confirmation before waiting for account work to drain', () => {
    // 主窗口点开另一个画布项目、画布正在问要不要关时换账号：那次点击占着账号工作，不先取消就要等关闭确认超时。
    const bodies = quiesceBodies()
    expect(bodies).toHaveLength(1)
    const cancel = bodies[0].indexOf('cancelPendingCanvasClose?.()')
    expect(cancel).toBeGreaterThan(-1)
    expect(cancel).toBeLessThan(bodies[0].indexOf('accountWork.whenIdle()'))
  })

  it('cancels video preparation before the first account switch wait', () => {
    const [quiesce] = quiesceBodies()
    const cancel = quiesce.indexOf('videoStudioRequests.cancelPending()')
    expect(cancel).toBeGreaterThan(-1)
    expect(cancel).toBeLessThan(quiesce.indexOf('await '))
  })

  it.each(['drained', 'expired', 'replaced'] as const)('keeps the DeepSeek host alive until chat drains during a switch (%s)', async outcome => {
    const [quiesce] = quiesceBodies()
    let finish!: () => void
    const stopped = new Promise<void>(resolve => { finish = resolve })
    const stopHost = vi.fn(async () => {})
    const idle = async () => {}
    const domainsQuiesced = vi.fn(() => stopped)
    let switching = true
    let revision = 1
    const run = vm.runInNewContext(`(${quiesce})`, {
      accounts: { getSiteId: () => 'xm', isTransitioning: () => switching, client: { getSessionState: vi.fn(), getSessionRevision: () => revision } },
      uiServices: { onQuiesceBeforePaymentSuspend: vi.fn(), domainsQuiesced },
      accountWork: { abortQueued: vi.fn(), whenIdle: idle },
      toolRouteFollowing: { setAccount: vi.fn() }, canvasFileHasOwner: false, cancelPendingCanvasClose: null,
      paymentWindow: { suspend: vi.fn() }, resolvePaymentAccountOwner: vi.fn(), videoStudioRequests: { cancelPending: vi.fn() },
      orcaWorkbenchHost: { quiesce: idle }, codexhostHost: { quiesce: stopHost }, acceleration: null,
      businesses: new Map(), invoicePortalWindow: { destroy: vi.fn() }, systemService: {},
    }) as () => Promise<void>
    const switchingAccount = run()
    await new Promise(resolve => setImmediate(resolve))
    expect(domainsQuiesced).toHaveBeenCalledOnce()
    expect(stopHost).not.toHaveBeenCalled()
    switching = outcome !== 'expired'
    if (outcome === 'replaced') revision += 1
    finish()
    await switchingAccount
    expect(stopHost).toHaveBeenCalledTimes(outcome === 'drained' ? 1 : 0)
  })
})

describe('main process unexpected exit', () => {
  it('only honours the simulated main process crash in development builds', () => {
    // 模拟开关走的是真的未捕获异常那条路，打包版认了，真机演示就混进崩溃上报的统计（D101）。
    const sourceText = readMainWiringSource()
    expect(sourceText.match(/process\.env\.XINGMANG_SIMULATE_MAIN_CRASH/g)).toHaveLength(1)
    const { source } = mainSource()
    const initializers: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'simulateUnexpectedExit' && node.initializer) {
        initializers.push(node.initializer.getText(source))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(initializers).toEqual(["!app.isPackaged && process.env.XINGMANG_SIMULATE_MAIN_CRASH === '1'"])
    // 开发态设了开关照样重开，不打包也能演一遍「重开一次、第二次不再重开」。
    expect(source.getText()).toContain('allowRelaunch: app.isPackaged || simulateUnexpectedExit,')
  })
})

describe('main process user agent', () => {
  it('drops the application name from the default user agent at the top level, after the CI marker and before startup', () => {
    // 默认 UA 要在任何会话建出来之前改好（third-party-user-agent.ts），CI 记号要先加上，两种 UA 才都带着它。
    const { source } = mainSource()
    const indexOf = (text: string) => source.statements.findIndex((statement) => statement.getText(source).includes(text))
    const marker = indexOf('ensureCiUserAgentMarker(app, process.env)')
    const policy = indexOf('installThirdPartyUserAgentPolicy(app)')
    const startup = indexOf('app.whenReady().then(')
    expect(marker).toBeGreaterThan(-1)
    expect(policy).toBeGreaterThan(marker)
    expect(startup).toBeGreaterThan(policy)
  })

  it('hooks the default session again once the app is ready', () => {
    const { source } = mainSource()
    expect(startupCallback(source).getText(source)).toContain('applyThirdPartyUserAgentPolicy(session.defaultSession)')
  })
})

describe('main process application protocol', () => {
  it('attaches the security policy to every xingmang:// file, worker scripts included', () => {
    // 页面的 <meta> 到不了后台线程，只有协议回包里的头才管得到拼片线程（app-protocol.ts）。
    const { source } = mainSource()
    const body = moduleFunction(source, 'registerApplicationProtocol').getText(source)
    expect(body).toContain("registerFileProtocol('xingmang'")
    // applicationResponseHeaders 是安全头再加一个 Document-Policy，app-protocol.test.ts 钉着安全头一条不少。
    expect(body).toContain('callback({ path: target, headers: applicationResponseHeaders() })')
    expect(body).not.toMatch(/callback\(\{ path: target \}\)/)
  })
})

describe('main process hang reports', () => {
  it('uses the current settings store privacy decision even before startup normalization', () => {
    const { source } = mainSource()
    const body = moduleFunction(source, 'crashReportingEnabled').getText(source)
    expect(body).toContain("new AppSettingsStore(path.join(app.getPath('userData'), 'settings.json')).read().crashReporting")
  })

  // 卡住时上报卡在哪（hang-report.ts）：跟着「自动发送错误报告」开关走、只在抽中的那部分打开里抓、一次打开各报一回。
  it('asks the renderer where it is stuck only when sampled, switched on and not asked yet', () => {
    const { source } = mainSource()
    const body = moduleFunction(source, 'reportRendererHang').getText(source)
    expect(body).toContain('if (rendererHangReported || !hangReportsSampled || !crashReportingEnabled()) return')
    expect(body.indexOf('rendererHangReported = true')).toBeLessThan(body.indexOf('collectRendererCallStack('))
    expect(readMainWiringSource()).toContain("    reportRendererHang(window, runtimeLog)\n")
  })

  it('arms the main-process watchdog only from a counted stall, only when sampled and switched on', () => {
    const sourceText = readMainWiringSource()
    expect(sourceText).toContain('if (hangReportsSampled && crashReportingEnabled()) mainHangWatchdog.arm()')
    expect(sourceText).toContain('if (update.crashReporting === false) mainHangWatchdog.stop()')
  })

  it('keeps every page, also a frame in a process of its own, from looking up outside addresses early', () => {
    expect(readMainWiringSource()).toContain("app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false')")
  })

  it('switches the call stack feature on without dropping an --enable-features someone else passed', () => {
    expect(readMainWiringSource()).toContain("app.commandLine.appendSwitch('enable-features', [app.commandLine.getSwitchValue('enable-features'), rendererCallStackFeature].filter(Boolean).join(','))")
  })
})

describe('main process external links', () => {
  function nonSiteAllowlistEntries(source: ts.SourceFile): string[] {
    const entries: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'nonSiteExternalUrlAllowlist' && node.initializer) {
        const list = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer
        if (ts.isArrayLiteralExpression(list)) entries.push(...list.elements.map((element) => element.getText(source)))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return entries
  }

  it('lets both ways out of a failed Claude Desktop install through the external link allowlist', () => {
    // 外链白名单是全等匹配（I12）：漏了这一条，错误框里的「下载离线安装包」点了只会报不允许打开（D64）。
    const { source } = mainSource()
    const entries = nonSiteAllowlistEntries(source)
    // 历史站那套包换成历史站教程页的同一节：每套包只放行自己那一条，仍是全等匹配。
    expect(entries).toContain('claudeDesktopOfflinePackagesUrlFor(packageSite)')
    // 「前往 Claude 官网」打开的 claude.com/download 经它收进来。
    expect(entries).toContain('...Object.values(externalClientOfficialDownloadUrls)')
    expect(source.getText()).toContain("import { claudeDesktopOfflinePackagesUrlFor } from './claude-desktop-install-failure'")
  })

  it('lets each package site through only its own download page and offline packages page', () => {
    const { source } = mainSource()
    const entries = nonSiteAllowlistEntries(source)
    expect(entries).toContain('appReleaseDownloadUrlFor(packageSite)')
    expect(source.getText()).toContain("import { appReleaseDownloadUrlFor } from './app-download-page'")
    // The site comes from the integrity-protected package.json marker only; a missing or unknown value means the 星芒站 package.
    expect(source.getText()).toContain('const packageSite = resolvePackageSite(applicationPackage.xingmangPackageSite)')
    expect(appReleaseDownloadUrlFor('xm')).toBe(appReleaseDownloadUrl)
    expect(appReleaseDownloadUrlFor(undefined)).toBe(appReleaseDownloadUrl)
    expect(appReleaseDownloadUrlFor('api')).toBe('https://docs-sub.solov.cc/guide/manager#download-installers')
    expect(claudeDesktopOfflinePackagesUrlFor('xm')).toBe(claudeDesktopOfflinePackagesUrl)
    expect(claudeDesktopOfflinePackagesUrlFor(undefined)).toBe(claudeDesktopOfflinePackagesUrl)
    expect(claudeDesktopOfflinePackagesUrlFor('api')).toBe('https://docs-sub.solov.cc/guide/manager#offline-packages')
    // A 星芒站 package must not let the history site's page through, and the other way round.
    expect(isAllowedExternalUrl(appReleaseDownloadUrlFor('api'), [appReleaseDownloadUrlFor('xm'), claudeDesktopOfflinePackagesUrlFor('xm')])).toBe(false)
    expect(isAllowedExternalUrl(appReleaseDownloadUrlFor('xm'), [appReleaseDownloadUrlFor('api'), claudeDesktopOfflinePackagesUrlFor('api')])).toBe(false)
  })

  // YF-4：yoyo 2026-11-11 亲手打字「飞书网址加」，白名单只多这一个网址；飞书别的页面、带参数的照样拦下。
  it('lets only the exact Feishu developer console address through for the phone remote card', () => {
    const { source } = mainSource()
    expect(nonSiteAllowlistEntries(source)).toContain('feishuDeveloperConsoleUrl')
    expect(feishuDeveloperConsoleUrl).toBe('https://open.feishu.cn/app')
    const allowlist = [feishuDeveloperConsoleUrl]
    expect(isAllowedExternalUrl('https://open.feishu.cn/app', allowlist)).toBe(true)
    for (const other of ['https://open.feishu.cn/', 'https://open.feishu.cn/app/cli_a1b2c3', 'https://open.feishu.cn/app?lang=zh-CN', 'https://open.feishu.cn.evil.example/app', 'http://open.feishu.cn/app']) {
      expect(isAllowedExternalUrl(other, allowlist)).toBe(false)
    }
  })

  // Codex「DeepSeek 开放平台」来源的「前往 DeepSeek 开放平台创建密钥」（2026-12-01 yoyo 回「DS正式文案确认」）：只多
  // DeepSeek 创建密钥那一页，DeepSeek 别的页面、带参数的、长得像的主机照样拦下。
  it('lets only the exact DeepSeek platform API keys page through for the configuration dialog', () => {
    const { source } = mainSource()
    expect(nonSiteAllowlistEntries(source)).toContain('deepSeekPlatformApiKeysUrl')
    expect(deepSeekPlatformApiKeysUrl).toBe('https://platform.deepseek.com/api_keys')
    const allowlist = [deepSeekPlatformApiKeysUrl]
    expect(isAllowedExternalUrl('https://platform.deepseek.com/api_keys', allowlist)).toBe(true)
    for (const other of ['https://platform.deepseek.com/', 'https://platform.deepseek.com/usage', 'https://platform.deepseek.com/api_keys?x=1', 'https://platform.deepseek.com.evil.example/api_keys', 'http://platform.deepseek.com/api_keys', 'https://api.deepseek.com/models']) {
      expect(isAllowedExternalUrl(other, allowlist)).toBe(false)
    }
  })
})

describe('main process startup order', () => {
  it('starts the subsystems in the order they depend on each other', () => {
    // 启动回调里直接跑的语句按源码先后执行（中间的 await 也是一句等完再走下一句），所以这里的先后就是启动时的先后。
    // 依赖举几条：线路先建好、先开始查，系统服务才拿得到线路；更新服务建在服务状态文件之前（读到的结果要交给它）；
    // 账号服务建好才恢复登录；加速宿主读完随包资源才恢复上次没改回的系统代理；通道先注册、协议先挂上，窗口才建，
    // 页面一加载就要调用它们；托盘最后建，它的菜单要读窗口和退出流程。
    const { source } = mainSource()
    const order = [
      'createQuitCleanup',
      'recoverPendingToolRoutes',
      'runCodexContextLimitsMigration',
      'createNetworkRoutes',
      'runClaudeDesktopModelRepair',
      'createAccelerationRouting',
      'createSystemService',
      'startCodexPayloadWatch',
      'startToolRouteFollowing',
      'createDiagnostics',
      'createUpdateFeed',
      'updateFeed.createUpdater',
      'cliHookEvents.start',
      'diagnostics.attachFeedbackDescribers',
      'createDesktopNotificationController',
      'registerApplicationProtocol',
      'createAccountStorage',
      'createAccountClientFactory',
      'createRealmAccountService',
      'createRealmBusinesses',
      'ensureBusiness',
      'protocol.handle',
      'createCanvasWindowController',
      'createPaymentWindowController',
      'settingsStore.normalize',
      'installXingmangAiSkillFiles',
      'accounts.restoreActive',
      'createAccelerationHostLoader',
      'createAccelerationServices',
      'createAccelerationPower',
      'registerIpcHandlers',
      'attachTrayAvailability',
      'createWindow',
      'createWindowLifecycle',
      'lifecycle.attach',
      'createApplicationTray',
    ]
    const calls = directCallPositions(source, startupCallback(source), order)
    for (const { callee, positions } of calls) expect({ callee, calls: positions.length }).toEqual({ callee, calls: 1 })
    const started = calls.map(({ callee, positions }) => ({ callee, at: positions[0] }))
    expect([...started].sort((a, b) => a.at - b.at).map(({ callee }) => callee)).toEqual(order)
    // 上一轮未决的配置可能也包含 Codex。只先发出恢复请求仍然会和迁移争用同一个文件。
    const callback = startupCallback(source)
    const recovered: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isAwaitExpression(node) && enclosingFunction(node) === callback && ts.isCallExpression(node.expression)
        && node.expression.expression.getText(source) === 'recoverPendingToolRoutes') {
        recovered.push(node.expression.getText(source))
      }
      ts.forEachChild(node, visit)
    }
    visit(callback)
    expect(recovered).toEqual(['recoverPendingToolRoutes(managerDataDirectory, rootedOptions.system.providerRoots)'])
    // 恢复未决写入失败时，不能让一次性的上下文迁移接着改客户的文件。
    const migration = callback.getText(source).match(/const migrationPromise = [^;]+?runCodexContextLimitsMigration\(/)?.[0]
    expect(migration).toMatch(/routeRecovery\.protected\.includes\('codex'\)\s*\?\s*Promise\.resolve\(null\)\s*:\s*runCodexContextLimitsMigration\(/)
  })

  it('neither reads nor waits for the bundled acceleration files at startup', () => {
    // 安装包里的加速内核三十多兆，慢盘、杀毒软件逐字节扫的电脑上校验要一两秒，绝大多数客户又不用加速。
    // 0.2.22 性能体检第 4 条起建窗口不等它；网络加速下线以后（0.2.24 启动速度深查 S-3）开机连读都不读：
    // 启动回调只把「怎么读」交给 createAccelerationHostLoader，它看过恢复记录、或者真用到加速时才调。
    const { source } = mainSource()
    const callback = startupCallback(source)
    const awaited: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isAwaitExpression(node) && enclosingFunction(node) === callback) awaited.push(node.expression.getText(source))
      ts.forEachChild(node, visit)
    }
    visit(callback)
    expect(awaited.filter((expression) => /ccelerationConfig|accelerationHost|AccelerationBundle/.test(expression))).toEqual([])
    const reads = directCallPositions(source, callback, [
      'readAccelerationConfig', 'readBundledAccelerationConfig', 'readAccelerationDevelopmentConfig', 'readAccelerationBundleStatus',
    ])
    for (const { callee, positions } of reads) expect({ callee, calls: positions.length }).toEqual({ callee, calls: 0 })
    const calls = directCallPositions(source, callback, ['createAccelerationHostLoader'])
    expect(calls[0].positions).toHaveLength(1)
    const host = calls[0].positions[0]
    function hostCall(node: ts.Node): ts.CallExpression | undefined {
      if (ts.isCallExpression(node) && node.getStart(source) === host) return node
      return ts.forEachChild(node, hostCall)
    }
    expect(hostCall(callback)?.arguments[0]?.getText(source)).toMatch(/^\{\s*read: readAccelerationConfig,/)
  })

  it('builds the routes before it starts checking them, and follows tool routes once a listener is attached', () => {
    // 应用线路先建、先订阅换线路的通知，再开始查；直连会话和工具线路在它们之间建好（查线路走的就是 relayFetch）。
    // 工具线路先挂上监听再开始查，换了线路才不会漏掉第一声。
    const { source } = parseWiringFile(path.join(__dirname, 'bootstrap', 'network-routes.ts'))
    const orders: Array<[string, string[]]> = [
      ['createNetworkRoutes', [
        'createRelayRouteController',
        'createSiteRouting',
        'createToolRouteController',
        'createToolRouteStatusBoard',
        'relayRouteController.subscribe',
        'relayRouteController.start',
      ]],
      ['startToolRouteFollowing', ['toolRouteController.subscribe', 'toolRouteController.start', 'powerMonitor.on', 'setInterval']],
    ]
    for (const [owner, order] of orders) {
      const calls = directCallPositions(source, moduleFunction(source, owner), order)
      for (const { callee, positions } of calls) expect({ owner, callee, calls: positions.length }).toEqual({ owner, callee, calls: 1 })
      const started = calls.map(({ callee, positions }) => ({ callee, at: positions[0] }))
      expect([...started].sort((a, b) => a.at - b.at).map(({ callee }) => callee)).toEqual(order)
    }
  })

  it('starts checking the historical site once its account signs in or is waiting to be restored', () => {
    // 开机只查星芒账号的站（bootstrap/network-routes.ts），历史账号的站靠账号服务每次变了都叫一声才开始查（0.2.22 性能体检第 11 条）。
    const { source } = mainSource()
    let onChanged: ts.ArrowFunction | undefined
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'onChanged' && ts.isArrowFunction(node.initializer)
        && ts.isCallExpression(node.parent.parent) && node.parent.parent.expression.getText(source) === 'createRealmAccountService') {
        onChanged = node.initializer
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (!onChanged) throw new Error('createRealmAccountService onChanged not found')
    const watched: string[] = []
    function collect(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'relayRouteController.ensureWatching') {
        watched.push(node.arguments.map((argument) => argument.getText(source)).join(', '))
      }
      ts.forEachChild(node, collect)
    }
    collect(onChanged)
    expect(watched).toEqual(['siteId', 'state.restoring.account.siteId'])
  })

  it('unlocks route following only after the real restore settles and the tool account hooks are bound', () => {
    const { source } = mainSource()
    const startup = startupCallback(source)
    const [restore, bind, ready] = directCallPositions(source, startup, [
      'accounts.restoreActive', 'registerIpcHandlers', 'accountSessionReady.then',
    ])
    for (const call of [restore, bind, ready]) expect(call.positions).toHaveLength(1)
    expect(restore.positions[0]).toBeLessThan(bind.positions[0])
    expect(bind.positions[0]).toBeLessThan(ready.positions[0])
    const gates: string[] = []
    const unlocks: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.initializer && enclosingFunction(node) === startup
        && ['accountRestore', 'accountSessionReady'].includes(node.name.getText(source))) {
        gates.push(node.initializer.getText(source))
      }
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'toolRouteFollowing.setReady') {
        const owner = enclosingFunction(node)
        if (!owner || !ts.isArrowFunction(owner) || !ts.isCallExpression(owner.parent)) throw new Error('unexpected route startup')
        expect(owner.parent.getStart(source)).toBe(ready.positions[0])
        unlocks.push(...stepStatements(source, owner))
      }
      ts.forEachChild(node, visit)
    }
    visit(startup)
    expect(gates).toEqual(['accounts.restoreActive()', expect.stringMatching(/^accountRestore\.then\(/)])
    expect(unlocks).toEqual(['toolRouteFollowing.setAccount(readRouteAccount())', 'toolRouteFollowing.setReady()'])
    // 注册时同步交进账号钩子。若改成等首次 IPC 调用才绑定，无窗口启动仍会漏掉。
    for (const [file, owner, callee] of [
      ['ipc.ts', 'registerIpcHandlers', 'registerConfigHandlers'],
      ['ipc/handlers/config.ts', 'registerConfigHandlers', 'service.bindToolRouteAccount'],
    ]) {
      const { source: registered } = parseWiringFile(path.join(__dirname, file))
      const [call] = directCallPositions(registered, moduleFunction(registered, owner), [callee])
      expect(call.positions).toHaveLength(1)
    }
  })

  it('suspends in-flight route checks before switching and accepts a promoted retry while its candidate is unwinding', () => {
    const { source } = mainSource()
    const callbacks = new Map<string, ts.ArrowFunction>()
    let identity = ''
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && ts.isArrowFunction(node.initializer) && ts.isCallExpression(node.parent.parent)
        && node.parent.parent.expression.getText(source) === 'createRealmAccountService') {
        callbacks.set(node.name.getText(source), node.initializer)
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && node.left.getText(source) === 'readRouteAccount' && ts.isArrowFunction(node.right) && ts.isBlock(node.right.body)) {
        identity = node.right.body.statements.map(statement => statement.getText(source)).join(' ')
      }
      ts.forEachChild(node, visit)
    }
    visit(startupCallback(source))
    expect(stepStatements(source, callbacks.get('quiesce')!)[0]).toBe('toolRouteFollowing.setAccount(null)')
    for (const event of ['onChanged', 'onTransitionSettled']) {
      expect(stepStatements(source, callbacks.get(event)!)).toContain('toolRouteFollowing.setAccount(readRouteAccount())')
    }
    // retryStalled 的 transition 已提交并通知时，外层 finally 尚未清掉 restoringAccount。
    // 此时要看已提交的账号；预览、未登录、仍等重试的情况照样不能写。
    expect(identity).not.toContain('restoringAccount(')
    expect(identity).toContain('previewOnboarding')
    expect(identity).toContain('accounts.stalledAccount()')
    expect(identity).toContain('state.authenticated && state.account')
    expect(identity).toContain('buildAccountIdentity(accounts.getSiteId(), state.account.userId, readAccountRevision())')
  })

  it('starts and pauses the Codex rollout watch from the same account gate as route following', () => {
    const { source } = mainSource()
    const links: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && ts.isCallExpression(node.parent.parent)) {
        const caller = node.parent.parent.expression.getText(source)
        const name = node.name.getText(source)
        if (['startCodexPayloadWatch', 'startToolRouteFollowing'].includes(caller)
          && ['readAccountOwner', 'runAccountWork', 'onReadyAccount'].includes(name)) {
          links.push(`${caller}.${name} = ${node.initializer.getText(source)}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(startupCallback(source))
    expect(links.sort()).toEqual([
      'startCodexPayloadWatch.readAccountOwner = () => readRouteAccount()',
      'startCodexPayloadWatch.runAccountWork = (task) => toolRouteFollowing.runPayload(task)',
      'startToolRouteFollowing.onReadyAccount = codexPayloadWatch.setAccount',
      'startToolRouteFollowing.readAccountOwner = () => readRouteAccount()',
      'startToolRouteFollowing.runAccountWork = (task) => accountWork.run(task)',
    ])
  })

  it('picks the update feed before it builds the updater, and reads service status once the updater exists', () => {
    // 包里那份还是直连那份更新目录开机就定（签名校验也在这时装上）；更新服务要等版本记录读好才建，
    // 服务状态文件读到的结果要交给它，所以监视器建在它后面。记在本地的远程开关在第一次读之前就摆上（D83），
    // 开机头几秒点的那一下也照它拦。
    const { source } = parseWiringFile(path.join(__dirname, 'bootstrap', 'updates.ts'))
    const feed = moduleFunction(source, 'createUpdateFeed')
    const orders: Array<[ts.FunctionDeclaration, string[]]> = [
      [feed, ['installStrictUpdateCodeSignatureVerifier', 'locateDirectUpdateFeed', 'useUpdateFeedLine']],
      // 摆开关那一步自己是个小函数（开机没读出来时还要再摆一次），里面确实交给了更新服务才算数。
      [innerFunction(innerFunction(feed, 'createUpdater'), 'restoreSavedSwitches'), ['serviceSwitchesStore.read', 'updaterService.restoreServiceSwitches']],
      [innerFunction(feed, 'createUpdater'), ['createUpdateRequestGuard', 'createUpdaterService', 'restoreSavedSwitches', 'createServiceStatusMonitor', 'serviceStatusMonitor?.start']],
    ]
    for (const [owner, order] of orders) {
      const calls = directCallPositions(source, owner, order)
      for (const { callee, positions } of calls) expect({ owner: owner.name?.text, callee, calls: positions.length }).toEqual({ owner: owner.name?.text, callee, calls: 1 })
      const started = calls.map(({ callee, positions }) => ({ callee, at: positions[0] }))
      expect([...started].sort((a, b) => a.at - b.at).map(({ callee }) => callee)).toEqual(order)
    }
  })

  it('switches update feeds without touching the updater channel', () => {
    // electron-updater 的 channel setter 会顺手把 allowDowngrade 打开；换地址一律走 setFeedURL，降级开关只由 updater.ts 的 checkWatched 按撤回名单设。
    const sourceText = readMainWiringSource()
    expect(sourceText).not.toMatch(/autoUpdater\.channel\s*=/)
    expect(sourceText).not.toMatch(/autoUpdater\.allowDowngrade\s*=/)
  })

  it('wires acceleration in the order each piece reads the one before it', () => {
    // 下载用的那条专用会话先建，下载线路换了才有地方设代理；Codex 桌面端的启动线路靠上面那份自动连接兜底。
    // 宿主一建好就把上次崩溃没改回的系统代理改回去。两种提醒建在加速服务之前，加速服务一出状态就交给它们；
    // 托盘读的是加速页那一套，所以最后建。
    const { source } = parseWiringFile(path.join(__dirname, 'bootstrap', 'acceleration.ts'))
    const orders: Array<[string, string[]]> = [
      ['createAccelerationRouting', [
        'session.fromPartition',
        'createDownloadAccelerationCoordinator',
        'createCodexDesktopAccelerationCoordinator',
        'createCodexDesktopStartupRouteCoordinator',
        'createManualRedirectFetch',
      ]],
      ['createAccelerationHost', ['createAccelerationDevelopmentHost', 'developmentAcceleration.recover']],
      ['createAccelerationServices', [
        'createAccelerationExpiryNotice',
        'createAccelerationInterruptionNotice',
        'createAccelerationService',
        'createUserAccelerationApi',
        'createTrayAccelerationCoordinator',
      ]],
    ]
    for (const [owner, order] of orders) {
      const calls = directCallPositions(source, moduleFunction(source, owner), order)
      for (const { callee, positions } of calls) expect({ owner, callee, calls: positions.length }).toEqual({ owner, callee, calls: 1 })
      const started = calls.map(({ callee, positions }) => ({ callee, at: positions[0] }))
      expect([...started].sort((a, b) => a.at - b.at).map(({ callee }) => callee)).toEqual(order)
    }
  })

  it('only hands a bootstrap module work from the startup callback itself', () => {
    // 从别的回调里才调用的启动步骤，先后就不再是源码里的先后了。
    const { source } = mainSource()
    const callback = startupCallback(source)
    const factories = new Set<string>()
    function collectImports(node: ts.Node): void {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
        && node.moduleSpecifier.text.startsWith('./bootstrap/') && node.importClause?.namedBindings
        && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const element of node.importClause.namedBindings.elements) {
          if (!element.isTypeOnly && !node.importClause.isTypeOnly) factories.add(element.name.text)
        }
      }
      ts.forEachChild(node, collectImports)
    }
    collectImports(source)
    const misplaced: string[] = []
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && factories.has(node.expression.getText(source)) && enclosingFunction(node) !== callback) {
        misplaced.push(`${node.expression.getText(source)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(factories.size).toBeGreaterThan(0)
    expect(misplaced).toEqual([])
  })
})

// The files main.ts pulls in before it can open a window: every value import reachable from it.
// `import type` and `import()` are left out, because the compiled CommonJS only requires those
// when the code that uses them runs.
function startupImports(): { files: Set<string>, packages: Set<string> } {
  const files = new Set<string>()
  const packages = new Set<string>()
  const pending = [path.join(__dirname, 'main.ts')]
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (files.has(file)) continue
    files.add(file)
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    for (const statement of source.statements) {
      const specifier = valueImportSpecifier(statement)
      if (specifier === null) continue
      if (!specifier.startsWith('.')) {
        packages.add(specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0])
        continue
      }
      const target = path.resolve(path.dirname(file), specifier)
      const resolved = [`${target}.ts`, path.join(target, 'index.ts')].find((candidate) => fs.existsSync(candidate))
      if (resolved) pending.push(resolved)
    }
  }
  return { files, packages }
}

function valueImportSpecifier(statement: ts.Statement): string | null {
  if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
    const clause = statement.importClause
    if (clause?.isTypeOnly) return null
    const bindings = clause?.namedBindings
    const typesOnly = clause !== undefined && !clause.name && bindings !== undefined && ts.isNamedImports(bindings)
      && bindings.elements.every((element) => element.isTypeOnly)
    return typesOnly ? null : statement.moduleSpecifier.text
  }
  if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
    if (statement.isTypeOnly) return null
    const clause = statement.exportClause
    const typesOnly = clause !== undefined && ts.isNamedExports(clause) && clause.elements.every((element) => element.isTypeOnly)
    return typesOnly ? null : statement.moduleSpecifier.text
  }
  return null
}

describe('main process startup imports', () => {
  it('leaves the QR code library and the health check out of startup until they are used', () => {
    const { files, packages } = startupImports()
    const loaded = new Set([...files].map((file) => path.relative(__dirname, file).split(path.sep).join('/')))
    // The walk itself reaches what startup does wire up.
    expect(packages.has('electron-updater')).toBe(true)
    expect(loaded.has('payment-window.ts')).toBe(true)
    expect(loaded.has('bootstrap/diagnostics.ts')).toBe(true)
    // 二维码只在扫码付款、扫码登录时画；检查页那一套只在跑检查、点「点这里就好」时用，都到那时才加载。
    expect(packages.has('qrcode')).toBe(false)
    expect(['diagnostics.ts', 'diagnostic-fixes.ts', 'diagnostics-dns-check.ts'].filter((file) => loaded.has(file))).toEqual([])
  })
})

describe('main process orca workbench wiring', () => {
  it('mounts workbench host through adapter only and preserves canvas project launch intake', () => {
    const sourceText = readMainWiringSource()
    expect(sourceText).toContain('createOrcaWorkbenchHost(')
    expect(sourceText).toContain('await orcaWorkbenchHost.quiesce()')
    expect(sourceText).toContain('resolveOrcaAccountLeaseFromSession(')
    expect(sourceText).toContain('orcaWorkbenchHost.syncAccount(')
    expect(sourceText).toContain('orcaWorkbenchHost.syncRemoteFeatureEnabled()')
    expect(sourceText).toContain('orcaWorkbenchHost.suspendForQuit()')
    expect(sourceText).toContain('orcaWorkbenchHost.resumeAfterAbortedQuit(')
    expect(sourceText).toContain('receiveCanvasProjectFile')
  })
})

describe('main process 1.0 UI shell wiring', () => {
  it('includes current accessibility settings in the independent crash page URL', () => {
    const { source } = mainSource()
    expect(moduleFunction(source, 'resolveUiCrashPageUrl').getText(source)).toContain('setWindowAppearanceQuery(url, initial)')
    const appearance = moduleFunction(source, 'setWindowAppearanceQuery').getText(source)
    for (const [setting, flag] of [['largeText', 'largeText'], ['highContrast', 'hc'], ['reducedMotion', 'reducedMotion']]) {
      expect(appearance).toContain(`if (initial.${setting}) url.searchParams.set('${flag}', '1')`)
    }
  })

  it('isolates classic IPC handlers, suppresses native titleBarOverlay, and forwards billing lifecycle hooks before payment suspend/resume', () => {
    const sourceText = readMainWiringSource()
    expect(sourceText).toContain("uiShell.activeUi === 'classic'\n      ? registerIpcHandlers(")
    expect(sourceText).toContain('!uiShell.customWindowButtons')
    expect(sourceText).toContain('setWindowTheme(contents, theme, uiShell.customWindowButtons)')
    expect(sourceText).toContain('customWindowButtons: uiShell.customWindowButtons')
    expect(sourceText).toContain('preload: uiShell.preloadPath')
    expect(sourceText).toContain('resolveUiShellSelection(')
    expect(sourceText).toContain('createUiServicesHost(')
    expect(sourceText).toContain('uiServices?.attachWindow(mainWindow)')
    expect(sourceText).toContain('uiServices?.onPaymentTerminal(event)')
    expect(sourceText).toContain('uiServices?.onAccountUsageChanged(event)')
    expect(sourceText).toContain('uiServices?.onOnline()')
    // 1.0 各领域：换账号要等它们停下，退出、重启、闲时安装都看它们还有没有活。
    expect(sourceText).toContain('Promise.all([accountWork.whenIdle(), uiServices?.domainsQuiesced(),')
    expect(sourceText).toContain("prepare: reason => reason === 'crash' ? uiChat?.quiesce() : uiServices?.prepareToQuit(reason)")
    expect(sourceText).toContain('suspendHost: () => codexhostHost.suspendForQuit()')
    expect(sourceText).toContain('stopProcesses: forceStopNativeChatProcesses')
    expect(sourceText).toMatch(/stopChatForQuit,\s*prepareToQuit: async/)
    expect(sourceText).toMatch(/onUpdateQuitAborted: \(\) => \{\s*resumeNativeChatProcesses\(\)/)
    expect(sourceText).toContain('buildChatReplyQuitPrompt(mainRendererRelease?.rendererWork ?? [], workLostOnQuit())')
    expect(sourceText).toContain('mainRendererRelease?.rendererBusy === true || (uiServices?.activeWork().length ?? 0) > 0')
    // 关窗口时的系统框选了退出就不再问第二遍，会没的东西要在这个框里说。
    expect(sourceText).toContain("closeDecisionDialogText(process.platform, trayReady, describeNotKept(workLostOnQuit(), '退出'))")

    const suspendHookAt = sourceText.indexOf('uiServices?.onQuiesceBeforePaymentSuspend()')
    const paymentSuspendAt = sourceText.indexOf('paymentWindow.suspend(')
    expect(suspendHookAt).toBeGreaterThan(-1)
    expect(paymentSuspendAt).toBeGreaterThan(suspendHookAt)

    const resumeHookAt = sourceText.indexOf('uiServices?.onTransitionSettledBeforePaymentResume()')
    const paymentResumeAt = sourceText.indexOf('paymentWindow.resume(')
    expect(resumeHookAt).toBeGreaterThan(-1)
    expect(paymentResumeAt).toBeGreaterThan(resumeHookAt)

    const changedHookAt = sourceText.indexOf('uiServices?.onAccountChanged()')
    const advanceGuardAt = sourceText.indexOf('if (!accountIdentity.advance(identity)) return')
    expect(changedHookAt).toBeGreaterThan(-1)
    expect(advanceGuardAt).toBeGreaterThan(changedHookAt)
  })
})
