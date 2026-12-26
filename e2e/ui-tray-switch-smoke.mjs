import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron } from '@playwright/test'
import { createSmokeRuntime, debuggerReleaseBudgetMs, whenOnlyDebuggerHoldsProcess } from './smoke-runtime.mjs'

const projectRoot = path.resolve('.')
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-ui-tray-switch-'))

const { stepBudgetMs, progress, withDeadline, trackProcessIds, releaseProcessIds, attachEvidence, run } = createSmokeRuntime({
  name: 'ui-tray-switch-smoke',
  stepBudgetMs: Number(process.env.XINGMANG_SMOKE_STEP_TIMEOUT_MS ?? 60_000),
  totalBudgetMs: Number(process.env.XINGMANG_SMOKE_TOTAL_TIMEOUT_MS ?? 240_000),
})

function bootFixture(config) {
  const fs = require('node:fs')
  const path = require('node:path')
  const { app, BrowserWindow, Menu, net, session, shell } = require('electron')
  if (path.resolve(require('node:os').homedir()) !== path.resolve(config.userHome)) throw new Error('Home isolation failed')
  app.setAppPath(config.projectRoot)
  app.setPath('userData', config.userData)
  app.setPath('home', config.userHome)

  const state = {
    trayLabels: [],
    trayClicks: [],
    relaunchCalls: [],
    lastActionId: 0,
    userData: app.getPath('userData'),
    processIds: [],
    commandLog: [],
    commandFailures: [],
    evidenceFailures: [],
  }

  let latestTrayTemplate = []
  const origBuildFromTemplate = Menu.buildFromTemplate.bind(Menu)
  const evidenceAttempts = 5
  let evidencePublished = true
  const pause = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
  const persist = () => {
    const staged = `${config.evidence}.tmp`
    for (let attempt = 1; attempt <= evidenceAttempts; attempt += 1) {
      try {
        fs.writeFileSync(staged, JSON.stringify(state, null, 2) + '\n', 'utf8')
        fs.renameSync(staged, config.evidence)
        evidencePublished = true
        return true
      } catch (error) {
        if (attempt < evidenceAttempts) { pause(attempt * 20); continue }
        evidencePublished = false
        if (state.evidenceFailures.length < 20) {
          state.evidenceFailures.push({ at: Date.now(), code: error?.code ?? null, message: String(error?.message ?? error) })
        }
      }
    }
    return false
  }

  Menu.buildFromTemplate = (template) => {
    if (Array.isArray(template) && template.some((entry) => entry && entry.label === '退出')) {
      latestTrayTemplate = template
      state.trayLabels = template
        .map((entry) => (typeof entry?.label === 'string' ? entry.label : null))
        .filter(Boolean)
      persist()
    }
    return origBuildFromTemplate(template)
  }

  app.relaunch = (options) => {
    state.relaunchCalls.push({ args: Array.isArray(options?.args) ? options.args : [] })
    persist()
  }

  const denyNetwork = () => { throw new Error('Network is disabled during ui-tray-switch smoke test') }
  net.fetch = async () => denyNetwork()
  globalThis.fetch = net.fetch
  net.request = denyNetwork
  shell.openExternal = async () => denyNetwork()
  for (const protocol of ['node:http', 'node:https']) {
    const transport = require(protocol)
    transport.request = denyNetwork
    transport.get = denyNetwork
  }
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }))
  })
  app.on('will-quit', persist)

  const recordCommandFailure = (stage, error) => {
    state.commandFailures.push({ stage, at: Date.now(), code: error?.code ?? null, message: String(error?.message ?? error) })
    persist()
  }

  const controlTimer = setInterval(() => {
    let scheduled
    try {
      if (!fs.existsSync(config.command)) {
        if (!evidencePublished) persist()
        return
      }
      scheduled = JSON.parse(fs.readFileSync(config.command, 'utf8'))
      fs.unlinkSync(config.command)
    } catch (error) {
      recordCommandFailure('read', error)
      return
    }
    try {
      if (!Number.isSafeInteger(scheduled.id) || scheduled.id <= state.lastActionId
        || !['inspect', 'click-tray', 'cleanup'].includes(scheduled.action)) {
        throw new Error('Invalid ui-tray-switch smoke command')
      }
      state.commandLog.push({ id: scheduled.id, action: scheduled.action, label: scheduled.label ?? null, at: Date.now() })
      state.lastActionId = scheduled.id
      state.processIds = app.getAppMetrics().map((entry) => entry.pid)
      if (scheduled.action === 'cleanup') {
        persist()
        app.exit(0)
        return
      }
      if (scheduled.action === 'click-tray') {
        const item = latestTrayTemplate.find((entry) => entry && entry.label === scheduled.label)
        if (!item || typeof item.click !== 'function') {
          throw new Error(`找不到托盘菜单项：${scheduled.label}`)
        }
        state.trayClicks.push({ id: scheduled.id, label: scheduled.label, at: Date.now() })
        persist()
        item.click({}, BrowserWindow.getAllWindows()[0] ?? null, {})
        return
      }
    } catch (error) {
      recordCommandFailure(`action:${scheduled?.action}`, error)
      return
    }
    persist()
  }, 25)
  controlTimer.unref()
  require(config.entry)
}

const mainProcessResponseTimeoutMs = Number(process.env.XINGMANG_SMOKE_COMMAND_TIMEOUT_MS ?? 30_000)
const commandPublishAttempts = 5

async function publishAtomically(staged, target, contents) {
  let lastError
  for (let attempt = 1; attempt <= commandPublishAttempts; attempt += 1) {
    try {
      await fs.writeFile(staged, contents, 'utf8')
      await fs.rename(staged, target)
      return
    } catch (error) {
      lastError = error
      if (attempt < commandPublishAttempts) await new Promise((resolve) => setTimeout(resolve, attempt * 20))
    }
  }
  throw lastError
}

async function waitUntil(read, accepts, label, timeout = mainProcessResponseTimeoutMs, abandoned = () => null) {
  const deadline = Date.now() + timeout
  let value
  while (Date.now() < deadline) {
    value = await read()
    if (accepts(value)) return value
    const abandonment = abandoned()
    if (abandonment) throw new Error(`${label} (${abandonment}): ${JSON.stringify(value)}`)
    await new Promise((resolve) => setTimeout(resolve, 75))
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`)
}

async function runLaunch({ stepName, userHome, userData, codexHome, appdata, localAppdata, expectedUi, trayClickLabel, expectRelaunch }) {
  const stepRoot = path.join(sandbox, stepName)
  const evidence = path.join(stepRoot, 'main-process.json')
  const commandPath = path.join(stepRoot, 'command.json')
  const bootstrap = path.join(stepRoot, 'bootstrap.cjs')
  await fs.mkdir(stepRoot, { recursive: true })
  attachEvidence(evidence)

  await fs.writeFile(bootstrap, `(${bootFixture.toString()})(${JSON.stringify({
    userHome,
    userData,
    projectRoot,
    evidence,
    command: commandPath,
    entry: path.join(projectRoot, 'dist-electron/platform/entry.js'),
  })})\n`, 'utf8')

  const env = {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
    APPDATA: appdata,
    LOCALAPPDATA: localAppdata,
    XINGMANG_CODEX_HOME_OVERRIDE: codexHome,
    XINGMANG_DISABLE_SINGLE_INSTANCE: '1',
    XINGMANG_UI: '1.0',
    XINGMANG_RENDERER: '',
    VITE_DEV_SERVER_URL: '',
    XINGMANG_PANELS_DEV_SERVER_URL: '',
    XINGMANG_UPDATE_DEV: '0',
    XINGMANG_DASHBOARD_PREVIEW: '0',
    XINGMANG_ONBOARDING_PREVIEW: '0',
    NODE_OPTIONS: '',
  }
  delete env.ELECTRON_RUN_AS_NODE
  if (process.platform === 'linux' && !env.LANG && !env.LC_ALL) env.LANG = 'C.UTF-8'

  const args = [bootstrap, `--user-data-dir=${userData}`]
  if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox')

  progress(`${stepName}: launching Electron (expecting ${expectedUi})`)
  const application = await withDeadline(`${stepName}: Electron launch`, stepBudgetMs, () => electron.launch({
    cwd: projectRoot,
    args,
    env,
    timeout: stepBudgetMs,
  }))
  const child = application.process()
  const scenarioProcessIds = new Set()
  if (child.pid) {
    scenarioProcessIds.add(child.pid)
    trackProcessIds([child.pid])
  }
  for (const [label, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    stream?.on('data', (chunk) => {
      const text = String(chunk).trimEnd()
      if (text) process.stderr.write(`[${stepName} main ${label}] ${text}\n`)
    })
  }

  let exited = false
  let exitResult = null
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => {
    exited = true
    exitResult = { code, signal }
    resolve(exitResult)
  }))
  const abandonedByExit = () => exited ? `the application exited first with ${JSON.stringify(exitResult)}` : null
  const readState = async () => {
    try { return JSON.parse(await fs.readFile(evidence, 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  const rememberProcessIds = (pids) => {
    for (const pid of pids ?? []) scenarioProcessIds.add(pid)
    trackProcessIds(pids)
  }
  let actionId = 0
  const scheduleAction = async (action, label = null) => {
    const command = { id: ++actionId, action, label }
    await publishAtomically(`${commandPath}.tmp`, commandPath, JSON.stringify(command))
    const state = await waitUntil(
      readState,
      (entry) => entry?.lastActionId === command.id,
      `Smoke command ${command.id} (${action}) was not acknowledged`,
      mainProcessResponseTimeoutMs,
      abandonedByExit,
    )
    rememberProcessIds(state.processIds)
    return state
  }

  let page
  const evaluate = (label, body) => withDeadline(`${stepName}: ${label}`, stepBudgetMs, () => page.evaluate(body))
  try {
    page = await withDeadline(`${stepName}: first window`, stepBudgetMs, () => application.firstWindow({ timeout: stepBudgetMs }))
    if (expectedUi === '1.0') {
      await withDeadline(`${stepName}: 1.0 home heading`, stepBudgetMs, () => page.getByText('想做什么，交给星芒').waitFor({ timeout: stepBudgetMs }))
      const bridgeState = await evaluate('inspect 1.0 globals', () => ({
        hasClassic: typeof window.xingmang !== 'undefined',
        hasUi: typeof window.xingmangUi === 'object' && window.xingmangUi !== null,
      }))
      assert.deepEqual(bridgeState, { hasClassic: false, hasUi: true })
    } else {
      await withDeadline(`${stepName}: classic welcome page`, stepBudgetMs, () => page.getByTestId('welcome-page').waitFor({ timeout: stepBudgetMs }))
      const bridgeState = await evaluate('inspect classic globals', () => ({
        hasClassic: typeof window.xingmang === 'object' && window.xingmang !== null,
        hasUi: typeof window.xingmangUi !== 'undefined',
      }))
      assert.deepEqual(bridgeState, { hasClassic: true, hasUi: false })
    }

    const inspectState = await waitUntil(
      async () => scheduleAction('inspect'),
      (entry) => Array.isArray(entry?.trayLabels) && entry.trayLabels.includes(trayClickLabel) && entry.trayLabels.includes('退出'),
      `${stepName}: tray menu did not expose "${trayClickLabel}"`,
    )
    assert.ok(inspectState.trayLabels.includes('退出'))

    const debuggerOnly = whenOnlyDebuggerHoldsProcess(child)
    const beforeClick = await scheduleAction('click-tray', trayClickLabel)
    assert.deepEqual(beforeClick.commandFailures, [])

    await withDeadline(`${stepName}: app exit`, 20_000, () => Promise.race([exitPromise, debuggerOnly]))
    const exit = await withDeadline(`${stepName}: inspector release`, debuggerReleaseBudgetMs, () => exitPromise)
    assert.equal(exit.code, 0)

    const finalState = JSON.parse(await fs.readFile(evidence, 'utf8'))
    assert.deepEqual(finalState.commandFailures, [])
    assert.equal(finalState.relaunchCalls.length, expectRelaunch ? 1 : 0)

    await waitUntil(() => Promise.resolve([...scenarioProcessIds].filter((pid) => {
      try { process.kill(pid, 0); return true } catch { return false }
    })), (pids) => pids.length === 0, `${stepName}: processes remained after tray action`)

    return finalState
  } finally {
    if (!exited) {
      await scheduleAction('cleanup').catch(() => undefined)
      await withDeadline(`${stepName}: close`, 20_000, () => application.close()).catch(() => undefined)
    }
    releaseProcessIds(scenarioProcessIds)
  }
}

async function main() {
  const userHome = path.join(sandbox, 'home')
  const userData = path.join(sandbox, 'user-data')
  const codexHome = path.join(userHome, '.codex')
  const appdata = path.join(sandbox, 'appdata')
  const localAppdata = path.join(sandbox, 'local-appdata')
  await fs.mkdir(codexHome, { recursive: true })
  await fs.mkdir(userData, { recursive: true })
  await fs.mkdir(appdata, { recursive: true })
  await fs.mkdir(localAppdata, { recursive: true })

  await fs.writeFile(path.join(userData, 'settings.json'), `${JSON.stringify({
    version: 2,
    workspace: userHome,
    theme: 'light',
    closeBehavior: 'tray',
    checkUpdatesOnStartup: false,
    runDiagnosticsOnStartup: false,
    crashReportingNoticeShown: true,
    usageStatsNoticeShown: true,
  })}\n`, 'utf8')

  const launchContext = { userHome, userData, codexHome, appdata, localAppdata }

  await runLaunch({
    ...launchContext,
    stepName: '01-v1-to-classic',
    expectedUi: '1.0',
    trayClickLabel: '切回经典界面',
    expectRelaunch: true,
  })
  const prefAfterClassic = JSON.parse(await fs.readFile(path.join(userData, 'ui-trial-preference.json'), 'utf8'))
  assert.equal(prefAfterClassic.ui, 'classic')

  await runLaunch({
    ...launchContext,
    stepName: '02-classic-to-v1',
    expectedUi: 'classic',
    trayClickLabel: '切回 1.0 新界面',
    expectRelaunch: true,
  })
  const prefAfterV1 = JSON.parse(await fs.readFile(path.join(userData, 'ui-trial-preference.json'), 'utf8'))
  assert.equal(prefAfterV1.ui, '1.0')

  await runLaunch({
    ...launchContext,
    stepName: '03-v1-quit-clean',
    expectedUi: '1.0',
    trayClickLabel: '退出',
    expectRelaunch: false,
  })

  const runtimeLogLines = (await fs.readFile(path.join(userData, 'logs', 'runtime.jsonl'), 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const selectedUiSequence = runtimeLogLines
    .filter((entry) => entry.source === 'main' && entry.event === 'ui.shell.selected')
    .map((entry) => entry.detail?.activeUi)
  assert.deepEqual(selectedUiSequence, ['1.0', 'classic', '1.0'])

  return { passed: true, sandbox, selectedUiSequence }
}

try {
  await run(main)
} finally {
  await fs.rm(sandbox, { recursive: true, force: true }).catch(() => undefined)
}
