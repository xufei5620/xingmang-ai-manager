import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const require = createRequire(import.meta.url)

const repoRoot = path.resolve(__dirname, '..')
const distOrcaEntry = path.join(repoRoot, 'dist-orca', 'main', 'xm-workbench.js')

if (!fs.existsSync(distOrcaEntry)) {
  throw new Error('缺少 dist-orca/main/xm-workbench.js，请先执行 npm run orca:prepare')
}

execFileSync(
  process.execPath,
  [path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(repoRoot, 'tsconfig.electron.json')],
  { cwd: repoRoot, stdio: 'inherit' },
)

const electronBinary = require('electron')
if (typeof electronBinary !== 'string' || !fs.existsSync(electronBinary)) {
  throw new Error('缺少 Electron 可执行文件')
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-orca-wb-dev-'))
const userDataRoot = path.join(tempRoot, 'userData')
const missingAppRoot = path.join(tempRoot, 'missing-app-root')
const driverPath = path.join(tempRoot, 'driver.cjs')

fs.mkdirSync(userDataRoot, { recursive: true })
fs.mkdirSync(missingAppRoot, { recursive: true })

const driverSource = `
const assert = require('node:assert/strict')
const { app, net } = require('electron')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const path = require('node:path')

const tempRoot = process.env.XM_WB_VERIFY_TEMP_ROOT
const userDataRoot = process.env.XM_WB_VERIFY_USER_DATA
const missingAppRoot = process.env.XM_WB_VERIFY_MISSING_ROOT
const repoRoot = process.env.XM_WB_VERIFY_REPO_ROOT

app.setPath('userData', userDataRoot)

const { createOrcaWorkbenchHost } = require(path.join(repoRoot, 'dist-electron', 'orca-workbench-host.js'))
const workbenchBundle = require(path.join(repoRoot, 'dist-orca', 'main', 'xm-workbench.js'))

const BLOCKED_DOMAINS = ['orca.dev', 'onorca.dev', 'clerk.accounts.dev', 'posthog.com']
const outboundCloudHits = []

function checkUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    if (BLOCKED_DOMAINS.some((domain) => host === domain || host.endsWith('.' + domain))) {
      outboundCloudHits.push(parsed.origin)
      return true
    }
  } catch {}
  return false
}

const origFetch = globalThis.fetch
if (typeof origFetch === 'function') {
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input && input.url) || ''
    if (checkUrl(url)) {
      return Promise.reject(new Error('Main-process Orca cloud guard intercepted fetch: ' + url))
    }
    return origFetch.call(globalThis, input, init)
  }
}

for (const mod of [http, https]) {
  for (const key of ['request', 'get']) {
    const orig = mod[key]
    mod[key] = (...args) => {
      const first = args[0]
      const target = typeof first === 'string' ? first : first instanceof URL ? first.toString() : (first && (first.href || first.hostname || first.host)) || ''
      if (target && checkUrl(target.startsWith('http') ? target : 'https://' + target)) {
        throw new Error('Main-process Orca cloud guard intercepted ' + key)
      }
      return orig.apply(mod, args)
    }
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return Boolean(err && err.code === 'EPERM')
  }
}

async function waitForPidDead(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return !isPidAlive(pid)
}

async function run() {
  const evidence = {
    helperRegistry: workbenchBundle.XM_WORKBENCH_HELPER_REGISTRY,
    stage1: {},
    stage2: {},
    stage3: {},
    stage4: {},
  }

  let featureEnabled = true
  const host = createOrcaWorkbenchHost({
    appRoot: repoRoot,
    appVersion: '1.0.0-dev-smoke',
    userDataRoot,
    isFeatureEnabled: (id) => (id === 'orca-workbench' ? featureEnabled : true),
  })

  // 阶段 1：未登录态 0 进程、0 云端请求
  const s1State = host.getState()
  assert.equal(s1State.phase, 'unauthenticated')
  assert.equal(s1State.helper, null)
  assert.equal(outboundCloudHits.length, 0)
  evidence.stage1 = { phase: s1State.phase, helperCount: 0, outboundCloudHits: outboundCloudHits.length }

  // 阶段 2：登录 A + 待机 2 秒，真实拉起 utilityProcess 与 node:sqlite 落盘
  const s2State = await host.syncAccount({ siteId: 'xm', userId: 1001, sessionRevision: 1 })
  assert.equal(s2State.phase, 'ready')
  const pidA1 = s2State.helper && s2State.helper.pid
  assert.ok(Number.isInteger(pidA1) && pidA1 > 0, 'helper pid must be assigned')
  assert.equal(isPidAlive(pidA1), true, 'helper pid must be alive')
  const dbPathA = path.join(userDataRoot, 'orca', 'solov', 'user-1001', 'profiles', 'default', 'profile-state.db')
  assert.equal(fs.existsSync(dbPathA), true, 'tenant sqlite database must exist for user A')

  await new Promise((r) => setTimeout(r, 2000))
  const pingA1 = await host.ping()
  assert.equal(pingA1.ok, true)
  assert.equal(pingA1.pid, pidA1)
  assert.equal(pingA1.decloudActive, true)
  assert.equal(pingA1.dbOpen, true)
  assert.equal(pingA1.blockedCloudAttempts, 0)
  assert.equal(outboundCloudHits.length, 0)
  evidence.stage2 = {
    phase: s2State.phase,
    pid: pidA1,
    dbCreated: true,
    pingOk: pingA1.ok,
    decloudActive: pingA1.decloudActive,
    blockedCloudAttempts: pingA1.blockedCloudAttempts,
    outboundCloudHits: outboundCloudHits.length,
  }

  // 阶段 3：切换账号 B（历史站 api）、登出、重登账号 A
  await host.quiesce()
  assert.equal(await waitForPidDead(pidA1), true, 'previous account helper PID must exit on quiesce')

  const s3B = await host.syncAccount({ siteId: 'api', userId: 2002, sessionRevision: 2 })
  assert.equal(s3B.phase, 'ready')
  const pidB = s3B.helper && s3B.helper.pid
  assert.ok(Number.isInteger(pidB) && pidB > 0 && pidB !== pidA1)
  assert.equal(isPidAlive(pidB), true)
  const dbPathB = path.join(userDataRoot, 'orca', 'solov-api', 'user-2002', 'profiles', 'default', 'profile-state.db')
  assert.equal(fs.existsSync(dbPathB), true, 'tenant sqlite database must exist for user B')

  // 验证远程开关停用与恢复
  featureEnabled = false
  const s3Disabled = await host.syncRemoteFeatureEnabled()
  assert.equal(s3Disabled.phase, 'disabled')
  assert.equal(await waitForPidDead(pidB), true, 'helper PID must exit when remote feature disabled')

  featureEnabled = true
  const s3Reenabled = await host.syncRemoteFeatureEnabled()
  assert.equal(s3Reenabled.phase, 'ready')
  const pidB2 = s3Reenabled.helper && s3Reenabled.helper.pid
  assert.ok(Number.isInteger(pidB2) && pidB2 > 0)

  // 登出清零
  const s3Logout = await host.syncAccount(null)
  assert.equal(s3Logout.phase, 'unauthenticated')
  assert.equal(await waitForPidDead(pidB2), true, 'helper PID must exit on logout')

  // 重登 A
  const s3ReloginA = await host.syncAccount({ siteId: 'xm', userId: 1001, sessionRevision: 3 })
  assert.equal(s3ReloginA.phase, 'ready')
  const pidA2 = s3ReloginA.helper && s3ReloginA.helper.pid
  assert.ok(Number.isInteger(pidA2) && pidA2 > 0 && pidA2 !== pidA1)
  const pingA2 = await host.ping()
  assert.equal(pingA2.ok, true)
  evidence.stage3 = {
    pidA1Exited: true,
    pidBExitedAfterDisable: true,
    pidB2ExitedOnLogout: true,
    reloginPidA2: pidA2,
    pingA2Ok: pingA2.ok,
  }

  // 阶段 4：退出清理 0 残留 + 子包缺失安全回退
  await host.dispose()
  assert.equal(await waitForPidDead(pidA2), true, 'helper PID must exit cleanly on dispose')

  const missingHost = createOrcaWorkbenchHost({
    appRoot: missingAppRoot,
    appVersion: '1.0.0-dev-smoke',
    userDataRoot: path.join(tempRoot, 'missing-userdata'),
    isFeatureEnabled: () => true,
  })
  const missingState = await missingHost.syncAccount({ siteId: 'xm', userId: 7, sessionRevision: 1 })
  assert.equal(missingState.phase, 'missing-bundle')
  assert.equal(missingState.bundlePresent, false)
  assert.equal(missingState.helper, null)
  await missingHost.dispose()
  assert.equal(outboundCloudHits.length, 0)

  evidence.stage4 = {
    disposedCleanly: true,
    missingBundlePhase: missingState.phase,
    outboundCloudHits: outboundCloudHits.length,
  }

  console.log(JSON.stringify(evidence, null, 2))
}

app.whenReady()
  .then(() => run())
  .then(() => {
    app.exit(0)
  })
  .catch((err) => {
    console.error(err)
    app.exit(1)
  })
`

fs.writeFileSync(driverPath, driverSource, 'utf8')

try {
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  childEnv.XM_WB_VERIFY_TEMP_ROOT = tempRoot
  childEnv.XM_WB_VERIFY_USER_DATA = userDataRoot
  childEnv.XM_WB_VERIFY_MISSING_ROOT = missingAppRoot
  childEnv.XM_WB_VERIFY_REPO_ROOT = repoRoot

  const result = spawnSync(electronBinary, ['--no-sandbox', driverPath], {
    cwd: repoRoot,
    env: childEnv,
    stdio: 'inherit',
  })

  if (result.error) throw result.error
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
