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

// 2632-8：网络出网拦截器必须在 require 宿主与工作台子包之前立即挂齐，覆盖 docs/1.0/07 §5.2 全部域名与路径（含 stably.ai）
const BLOCKED_DOMAINS = [
  'orca.dev',
  'onorca.dev',
  'stably.ai',
  'clerk.accounts.dev',
  'posthog.com',
  'backend.composio.dev',
  'dns.google',
  'cdn.agentclientprotocol.com',
  'huggingface.co',
  'schemastore.org',
  'json-schema.org',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'avatars.githubusercontent.com',
  'docs.canvas.best',
  'hm.baidu.com',
  'googletagmanager.com',
]
const BLOCKED_PATH_PREFIXES = [
  { hostname: 'www.google.com', pathPrefix: '/s2/favicons' },
  { hostname: 'github.com', pathPrefix: '/stablyai/orca' },
  { hostname: 'raw.githubusercontent.com', pathPrefix: '/stablyai/orca' },
  { hostname: 'github.com', pathPrefix: '/stablyai/orca-plugins' },
  { hostname: 'github.com', pathPrefix: '/stablyai/orca-community-plugins' },
]
const BLOCKED_SUBSTRINGS = ['antigravity-cli-auto-updater']
const outboundCloudHits = []

function checkUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase().replace(/\\.+$/, '')
    const pathname = parsed.pathname.toLowerCase()
    const hitDomain = BLOCKED_DOMAINS.some((domain) => host === domain || host.endsWith('.' + domain))
    const hitPath = BLOCKED_PATH_PREFIXES.some(
      (rule) => host === rule.hostname && (pathname === rule.pathPrefix || pathname.startsWith(rule.pathPrefix + '/')),
    )
    const hitSubstr = BLOCKED_SUBSTRINGS.some((token) => rawUrl.toLowerCase().includes(token))
    if (hitDomain || hitPath || hitSubstr) {
      outboundCloudHits.push(parsed.origin + parsed.pathname)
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

if (net && typeof net.fetch === 'function') {
  const origNetFetch = net.fetch.bind(net)
  net.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input && input.url) || ''
    if (checkUrl(url)) {
      return Promise.reject(new Error('Main-process Orca cloud guard intercepted net.fetch: ' + url))
    }
    return origNetFetch(input, init)
  }
}

if (net && typeof net.request === 'function') {
  const origNetRequest = net.request.bind(net)
  net.request = (options) => {
    const target = typeof options === 'string' ? options : (options && (options.url || (options.hostname ? 'https://' + options.hostname + (options.path || '/') : ''))) || ''
    if (target && checkUrl(target)) {
      throw new Error('Main-process Orca cloud guard intercepted net.request')
    }
    return origNetRequest(options)
  }
}

const tempRoot = process.env.XM_WB_VERIFY_TEMP_ROOT
const userDataRoot = process.env.XM_WB_VERIFY_USER_DATA
const missingAppRoot = process.env.XM_WB_VERIFY_MISSING_ROOT
const repoRoot = process.env.XM_WB_VERIFY_REPO_ROOT

app.setPath('userData', userDataRoot)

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

async function assertStageZeroHits(stageName, beforeCount, pingResult) {
  assert.equal(outboundCloudHits.length - beforeCount, 0, stageName + ': 主进程不得命中黑名单域名')
  if (pingResult) {
    assert.equal(pingResult.decloudActive, true, stageName + ': 助手 decloud 守卫必须开启')
    assert.equal(pingResult.blockedCloudAttempts, 0, stageName + ': 助手进程拦截黑名单尝试次数必须为 0')
  }
}

async function assertTotalZeroHits(label, totalCount) {
  assert.equal(totalCount, 0, label + ': 累计主进程黑名单出网次数必须为 0')
}

async function assertDisposedHelperZeroHits(stageName, disposedEvidence) {
  assert.ok(disposedEvidence, stageName + ': 缺少助手关停回执证据（未验证）')
  assert.equal(disposedEvidence.shutdownAckReceived, true, stageName + ': 助手退出前未收到关停回执（未验证）')
  assert.equal(disposedEvidence.verified, true, stageName + ': 助手关停证据未验证')
  assert.equal(disposedEvidence.decloudActive, true, stageName + ': 助手关停回执显示断云守卫未激活')
  assert.equal(disposedEvidence.blockedCloudAttempts, 0, stageName + ': 助手关停回执显示存在拦截的黑名单尝试')
}

function makeFakeUtilityChild(pid, onShutdown) {
  const { EventEmitter } = require('node:events')
  const child = new EventEmitter()
  child.pid = pid
  child.postedMessages = []
  child.postMessage = (msg) => {
    child.postedMessages.push(msg)
    if (msg && msg.type === 'ping') {
      queueMicrotask(() => {
        child.emit('message', {
          type: 'pong',
          requestId: msg.requestId,
          pid,
          lease: child.lease,
          uptimeMs: 10,
          decloudActive: true,
          blockedCloudAttempts: 0,
          dbOpen: true,
        })
      })
    } else if (msg && msg.type === 'shutdown') {
      queueMicrotask(() => onShutdown(child, msg))
    }
  }
  child.kill = () => {
    child.emit('exit', 0)
    return true
  }
  return child
}

async function runStage1Open({ stageName, loadModules, appRoot, userDataPath, isFeatureEnabled, resetHits }) {
  if (resetHits) {
    outboundCloudHits.length = 0
  }
  // 2632-8：第一段起点必须覆盖宿主/子包模块加载与创建宿主之前，防止加载期隐式出网漏过分段断言
  const before = outboundCloudHits.length
  const { createOrcaWorkbenchHost, workbenchBundle } = await loadModules()
  const host = createOrcaWorkbenchHost({
    appRoot,
    appVersion: '1.0.0-dev-smoke',
    userDataRoot: userDataPath,
    isFeatureEnabled,
  })
  const state = host.getState()
  assert.equal(state.phase, 'unauthenticated')
  assert.equal(state.helper, null)
  return {
    createOrcaWorkbenchHost,
    workbenchBundle,
    host,
    state,
    before,
    get stageHits() {
      return outboundCloudHits.length - before
    },
    get totalHits() {
      return outboundCloudHits.length
    },
    assertZero: () => assertStageZeroHits(stageName, before, null),
    assertTotalZero: (label = stageName + '_total') => assertTotalZeroHits(label, outboundCloudHits.length),
  }
}

async function run() {
  let featureEnabled = true
  const s1 = await runStage1Open({
    stageName: 'stage1_open',
    loadModules: () => ({
      createOrcaWorkbenchHost: require(path.join(repoRoot, 'dist-electron', 'orca-workbench-host.js')).createOrcaWorkbenchHost,
      workbenchBundle: require(path.join(repoRoot, 'dist-orca', 'main', 'xm-workbench.js')),
    }),
    appRoot: repoRoot,
    userDataPath: userDataRoot,
    isFeatureEnabled: (id) => (id === 'orca-workbench' ? featureEnabled : true),
    resetHits: false,
  })
  const { createOrcaWorkbenchHost, workbenchBundle, host, state: s1State, before: s1Before } = s1

  const evidence = {
    helperRegistry: workbenchBundle.XM_WORKBENCH_HELPER_REGISTRY,
    stage1_open: {},
    stage2_standby: {},
    stage3_switch: {},
    stage4_quit: {},
    negativeControl: {},
  }

  // 阶段 1（打开，含模块加载与宿主创建）：未登录态 0 进程、0 云端请求
  await s1.assertZero()
  evidence.stage1_open = {
    phase: s1State.phase,
    helperCount: 0,
    mainOutboundCloudHits: outboundCloudHits.length - s1Before,
  }

  // 阶段 2（待机）：登录 A + 待机 2 秒，真实拉起 utilityProcess 与 node:sqlite 落盘并核对 04 目录 xm-account
  const s2Before = outboundCloudHits.length
  const s2State = await host.syncAccount({ siteId: 'xm', userId: 1001, sessionRevision: 1 })
  assert.equal(s2State.phase, 'ready')
  assert.equal(s2State.tenantScopeLabel, 'orca/xm-account/user-1001')
  const pidA1 = s2State.helper && s2State.helper.pid
  assert.ok(Number.isInteger(pidA1) && pidA1 > 0, 'helper pid must be assigned')
  assert.equal(isPidAlive(pidA1), true, 'helper pid must be alive')
  const dbPathA = path.join(userDataRoot, 'orca', 'xm-account', 'user-1001', 'profiles', 'default', 'profile-state.db')
  assert.equal(fs.existsSync(dbPathA), true, 'tenant sqlite database must exist for user A under xm-account')

  await new Promise((r) => setTimeout(r, 2000))
  const pingA1 = await host.ping()
  assert.equal(pingA1.ok, true)
  assert.equal(pingA1.pid, pidA1)
  assert.equal(pingA1.dbOpen, true)
  await assertStageZeroHits('stage2_standby', s2Before, pingA1)
  evidence.stage2_standby = {
    phase: s2State.phase,
    tenantScopeLabel: s2State.tenantScopeLabel,
    pid: pidA1,
    dbCreated: true,
    pingOk: pingA1.ok,
    decloudActive: pingA1.decloudActive,
    helperBlockedCloudAttempts: pingA1.blockedCloudAttempts,
    mainOutboundCloudHits: outboundCloudHits.length - s2Before,
  }

  // 阶段 3（切号/停用恢复/登出/重登）：逐段在活进程 ping 与退出关停回执上收齐主进程与助手全部证据
  const s3Before = outboundCloudHits.length
  await host.quiesce()
  assert.equal(await waitForPidDead(pidA1), true, 'previous account helper PID must exit on quiesce')
  const exitEvA1 = host.getLastDisposedHelperEvidence()
  await assertDisposedHelperZeroHits('stage3_quiesce_A1', exitEvA1)

  const s3B = await host.syncAccount({ siteId: 'api', userId: 2002, sessionRevision: 2 })
  assert.equal(s3B.phase, 'ready')
  assert.equal(s3B.tenantScopeLabel, 'orca/api-account/user-2002')
  const pidB = s3B.helper && s3B.helper.pid
  assert.ok(Number.isInteger(pidB) && pidB > 0 && pidB !== pidA1)
  assert.equal(isPidAlive(pidB), true)
  const dbPathB = path.join(userDataRoot, 'orca', 'api-account', 'user-2002', 'profiles', 'default', 'profile-state.db')
  assert.equal(fs.existsSync(dbPathB), true, 'tenant sqlite database must exist for user B under api-account')
  const pingB = await host.ping()
  assert.equal(pingB.ok, true)
  assert.equal(pingB.pid, pidB)
  assert.equal(pingB.dbOpen, true)
  await assertStageZeroHits('stage3_switch_B', s3Before, pingB)

  // 验证远程开关停用与恢复
  featureEnabled = false
  const s3Disabled = await host.syncRemoteFeatureEnabled()
  assert.equal(s3Disabled.phase, 'disabled')
  assert.equal(await waitForPidDead(pidB), true, 'helper PID must exit when remote feature disabled')
  const exitEvB1 = host.getLastDisposedHelperEvidence()
  await assertDisposedHelperZeroHits('stage3_disable_B1', exitEvB1)

  featureEnabled = true
  const s3Reenabled = await host.syncRemoteFeatureEnabled()
  assert.equal(s3Reenabled.phase, 'ready')
  const pidB2 = s3Reenabled.helper && s3Reenabled.helper.pid
  assert.ok(Number.isInteger(pidB2) && pidB2 > 0)
  const pingB2 = await host.ping()
  assert.equal(pingB2.ok, true)
  await assertStageZeroHits('stage3_reenable_B', s3Before, pingB2)

  // 登出清零
  const s3Logout = await host.syncAccount(null)
  assert.equal(s3Logout.phase, 'unauthenticated')
  assert.equal(await waitForPidDead(pidB2), true, 'helper PID must exit on logout')
  const exitEvB2 = host.getLastDisposedHelperEvidence()
  await assertDisposedHelperZeroHits('stage3_logout_B2', exitEvB2)

  // 重登 A
  const s3ReloginA = await host.syncAccount({ siteId: 'xm', userId: 1001, sessionRevision: 3 })
  assert.equal(s3ReloginA.phase, 'ready')
  const pidA2 = s3ReloginA.helper && s3ReloginA.helper.pid
  assert.ok(Number.isInteger(pidA2) && pidA2 > 0 && pidA2 !== pidA1)
  const pingA2 = await host.ping()
  assert.equal(pingA2.ok, true)
  await assertStageZeroHits('stage3_relogin_A', s3Before, pingA2)
  evidence.stage3_switch = {
    pidA1Exited: true,
    exitEvidenceA1: exitEvA1,
    pidB,
    pingBOk: pingB.ok,
    pingBBlockedCloudAttempts: pingB.blockedCloudAttempts,
    pidBExitedAfterDisable: true,
    exitEvidenceB1: exitEvB1,
    pidB2,
    pingB2BlockedCloudAttempts: pingB2.blockedCloudAttempts,
    pidB2ExitedOnLogout: true,
    exitEvidenceB2: exitEvB2,
    reloginPidA2: pidA2,
    pingA2Ok: pingA2.ok,
    pingA2BlockedCloudAttempts: pingA2.blockedCloudAttempts,
    mainOutboundCloudHits: outboundCloudHits.length - s3Before,
  }

  // 阶段 4（退出）：退出清理 0 残留 + 关停回执最终证据 + 子包缺失安全回退 + 总量断言
  const s4Before = outboundCloudHits.length
  const preExitPing = await host.ping()
  assert.equal(preExitPing.ok, true)
  await host.dispose()
  assert.equal(await waitForPidDead(pidA2), true, 'helper PID must exit cleanly on dispose')
  const exitEvA2 = host.getLastDisposedHelperEvidence()
  await assertDisposedHelperZeroHits('stage4_dispose_A2', exitEvA2)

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
  await assertStageZeroHits('stage4_quit', s4Before, preExitPing)
  await assertTotalZeroHits('total_stages_1_to_4', outboundCloudHits.length)

  evidence.stage4_quit = {
    disposedCleanly: true,
    preExitHelperBlockedCloudAttempts: preExitPing.blockedCloudAttempts,
    exitEvidenceA2: exitEvA2,
    missingBundlePhase: missingState.phase,
    mainOutboundCloudHits: outboundCloudHits.length - s4Before,
    totalMainOutboundCloudHits: outboundCloudHits.length,
  }

  // 2632-8 四阶段差异化负控（仅覆盖 Orca 自家服务：stably.ai / orca.dev / onorca.dev）：
  // 负控 1：从正式首段入口 runStage1Open 运行加载替身，模拟模块加载阶段 1 次命中，分别验证首段与总量拦截，再恢复零命中通过
  globalThis.__xmVerifyRealExports = {
    createOrcaWorkbenchHost,
    workbenchBundle,
  }
  const loadHitShimPath = path.join(tempRoot, 'stage1-load-hit-shim.cjs')
  const loadCleanShimPath = path.join(tempRoot, 'stage1-load-clean-shim.cjs')
  const nl = String.fromCharCode(10)
  fs.writeFileSync(
    loadHitShimPath,
    [
      "try { require('node:https').get('https://stably.ai/api/ping') } catch {}",
      'module.exports = globalThis.__xmVerifyRealExports',
    ].join(nl) + nl,
    'utf8',
  )
  fs.writeFileSync(
    loadCleanShimPath,
    'module.exports = globalThis.__xmVerifyRealExports' + nl,
    'utf8',
  )

  const negS1Hit = await runStage1Open({
    stageName: 'neg_stage1_load_only',
    loadModules: () => require(loadHitShimPath),
    appRoot: repoRoot,
    userDataPath: path.join(tempRoot, 'neg1-hit-userdata'),
    isFeatureEnabled: () => true,
    resetHits: true,
  })
  assert.equal(negS1Hit.stageHits, 1)
  assert.equal(negS1Hit.totalHits, 1)
  await assert.rejects(() => negS1Hit.assertZero(), /黑名单/)
  await assert.rejects(() => negS1Hit.assertTotalZero('neg_stage1_total'), /累计主进程黑名单/)
  await negS1Hit.host.dispose()

  const negS1Clean = await runStage1Open({
    stageName: 'neg_stage1_load_clean',
    loadModules: () => require(loadCleanShimPath),
    appRoot: repoRoot,
    userDataPath: path.join(tempRoot, 'neg1-clean-userdata'),
    isFeatureEnabled: () => true,
    resetHits: true,
  })
  assert.equal(negS1Clean.stageHits, 0)
  assert.equal(negS1Clean.totalHits, 0)
  await negS1Clean.assertZero()
  await negS1Clean.assertTotalZero('neg_stage1_clean_total')
  await negS1Clean.host.dispose()
  delete globalThis.__xmVerifyRealExports

  // 负控 2：stage2 待机阶段命中（主进程与助手端）
  const negS2Before = outboundCloudHits.length
  let rejected2 = false
  try {
    https.get('https://api.orca.dev/v1/session')
  } catch {
    rejected2 = true
  }
  assert.equal(rejected2, true)
  assert.equal(outboundCloudHits.length - negS2Before, 1)
  await assert.rejects(() => assertStageZeroHits('neg_stage2_standby_main', negS2Before, null), /黑名单/)
  await assert.rejects(
    () => assertStageZeroHits('neg_stage2_standby_helper', outboundCloudHits.length, { decloudActive: true, blockedCloudAttempts: 1 }),
    /拦截/,
  )

  // 负控 3：stage3 切号主进程命中 + 助手退出前最后一次命中（ping 为 0，shutdown-ack 报告 1 次拦截后再退出）
  const negS3Before = outboundCloudHits.length
  let rejected3 = false
  try {
    await net.fetch('https://connector.orca.dev/ws')
  } catch {
    rejected3 = true
  }
  assert.equal(rejected3, true)
  assert.equal(outboundCloudHits.length - negS3Before, 1)
  await assert.rejects(() => assertStageZeroHits('neg_stage3_switch_main', negS3Before, null), /黑名单/)

  const negHost3 = createOrcaWorkbenchHost({
    appRoot: repoRoot,
    appVersion: '1.0.0-dev-smoke',
    userDataRoot: path.join(tempRoot, 'neg3-userdata'),
    isFeatureEnabled: () => true,
    adapterOptions: {
      exists: () => true,
      loadBundle: () => ({
        mount: (ctx) => {
          const fakeChild = makeFakeUtilityChild(98003, (child, shutdownMsg) => {
            child.emit('message', {
              type: 'shutdown-ack',
              requestId: shutdownMsg.requestId,
              blockedCloudAttempts: 1,
              decloudActive: true,
            })
            child.emit('exit', 0)
          })
          fakeChild.lease = { ...ctx.lease }
          return workbenchBundle.mount(ctx, {
            forkProcess: () => {
              queueMicrotask(() => {
                fakeChild.emit('message', {
                  type: 'ready',
                  helperId: 'orca-backend',
                  pid: 98003,
                  lease: { ...ctx.lease },
                  decloudActive: true,
                  dbOpen: true,
                  blockedCloudAttempts: 0,
                  tenantStorageRelativePath: 'profiles/default/profile-state.db',
                })
              })
              return fakeChild
            },
          })
        },
      }),
    },
  })
  assert.equal((await negHost3.syncAccount({ siteId: 'xm', userId: 3001, sessionRevision: 1 })).phase, 'ready')
  assert.equal((await negHost3.ping()).blockedCloudAttempts, 0)
  await negHost3.dispose()
  const negEv3 = negHost3.getLastDisposedHelperEvidence()
  assert.equal(negEv3 && negEv3.shutdownAckReceived, true)
  assert.equal(negEv3 && negEv3.verified, true)
  assert.equal(negEv3 && negEv3.blockedCloudAttempts, 1)
  await assert.rejects(() => assertDisposedHelperZeroHits('neg_stage3_last_hit', negEv3), /拦截/)

  // 负控 4：stage4 退出主进程命中 + 助手无 shutdown-ack 退出（必须允许正常结束进程但标为未验证并拒绝）
  const negS4Before = outboundCloudHits.length
  let rejected4 = false
  try {
    http.request({ hostname: 'push.onorca.dev', path: '/register' })
  } catch {
    rejected4 = true
  }
  assert.equal(rejected4, true)
  assert.equal(outboundCloudHits.length - negS4Before, 1)
  await assert.rejects(() => assertStageZeroHits('neg_stage4_quit_main', negS4Before, null), /黑名单/)

  const negHost4 = createOrcaWorkbenchHost({
    appRoot: repoRoot,
    appVersion: '1.0.0-dev-smoke',
    userDataRoot: path.join(tempRoot, 'neg4-userdata'),
    isFeatureEnabled: () => true,
    adapterOptions: {
      exists: () => true,
      loadBundle: () => ({
        mount: (ctx) => {
          const fakeChild = makeFakeUtilityChild(98004, (child) => {
            child.emit('exit', 0)
          })
          fakeChild.lease = { ...ctx.lease }
          return workbenchBundle.mount(ctx, {
            gracefulShutdownMs: 30,
            killWaitMs: 30,
            forkProcess: () => {
              queueMicrotask(() => {
                fakeChild.emit('message', {
                  type: 'ready',
                  helperId: 'orca-backend',
                  pid: 98004,
                  lease: { ...ctx.lease },
                  decloudActive: true,
                  dbOpen: true,
                  blockedCloudAttempts: 0,
                  tenantStorageRelativePath: 'profiles/default/profile-state.db',
                })
              })
              return fakeChild
            },
          })
        },
      }),
    },
  })
  assert.equal((await negHost4.syncAccount({ siteId: 'xm', userId: 3002, sessionRevision: 1 })).phase, 'ready')
  assert.equal((await negHost4.ping()).blockedCloudAttempts, 0)
  await negHost4.dispose()
  const negEv4 = negHost4.getLastDisposedHelperEvidence()
  assert.equal(negEv4 && negEv4.shutdownAckReceived, false)
  assert.equal(negEv4 && negEv4.verified, false)
  assert.equal(negEv4 && negEv4.blockedCloudAttempts, null)
  await assert.rejects(() => assertDisposedHelperZeroHits('neg_stage4_no_ack', negEv4), /未验证/)

  evidence.negativeControl = {
    stage1LoadHitRejected: true,
    stage1LoadTotalHitRejected: true,
    stage1LoadCleanPassed: true,
    stage2StandbyHitRejected: true,
    stage3LastHitBeforeExitRejected: true,
    stage4NoShutdownAckRejected: true,
    recordedNegMainHits: outboundCloudHits.length,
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
