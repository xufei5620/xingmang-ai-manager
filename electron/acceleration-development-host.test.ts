import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accelerationBonusCode, accelerationConflictKinds } from './acceleration-contract'
import { accelerationDevelopmentDirectory, accelerationPreviousOwnerRetryAtMs, accelerationProxyJournalPath, accelerationProxyRecoveryRetryDelaysMs, accelerationStartFailureDescriptions, createAccelerationDevelopmentHost, hasAccelerationProxyRecoveryRecords, parseAccelerationDevelopmentConfig, parseAccelerationEntitlementSource, readAccelerationDevelopmentConfig } from './acceleration-development-host'

const mocks = vi.hoisted(() => ({ fork: vi.fn(), spawn: vi.fn(), read: vi.fn(), environment: vi.fn(), profile: vi.fn(), profileCleanup: vi.fn() }))
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), fork: mocks.fork, spawn: mocks.spawn }))
vi.mock('./safe-local-data', async (original) => ({ ...await original<typeof import('./safe-local-data')>(), readSafeUtf8File: mocks.read }))
vi.mock('./command-runner', async (original) => ({ ...await original<typeof import('./command-runner')>(), trustedCommandEnvironment: mocks.environment }))
vi.mock('./acceleration-electron-profile', () => ({ createAccelerationElectronProfile: mocks.profile }))

const config = { version: 1 as const, corePath: path.resolve('private', 'mihomo.exe'), coreSha256: 'a'.repeat(64), profilePath: path.resolve('private', 'nodes.yaml') }
const dataDirectory = path.resolve('private', 'app-data')

class FakeWorker extends EventEmitter {
  connected = true
  autoInit = true
  autoDispose = true
  sent: Array<Record<string, unknown>> = []
  send = vi.fn((message: Record<string, unknown>, callback: (error: Error | null) => void) => {
    this.sent.push(message)
    callback(null)
    if (message.operation === 'init' && this.autoInit || message.operation === 'dispose' && this.autoDispose) {
      this.respond(Number(message.id), true)
    }
    return true
  })
  disconnect = vi.fn(() => { this.connected = false; this.emit('disconnect') })
  respond(id: number, ok: boolean, value?: unknown) { this.emit('message', { id, ok, value }) }
}

async function flush() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }
function setup(worker = new FakeWorker(), extraConfig: Record<string, unknown> = {}) {
  mocks.fork.mockReturnValue(worker)
  const host = createAccelerationDevelopmentHost({ config: { ...config, ...extraConfig }, dataDirectory })
  return { worker, host }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  mocks.fork.mockReset()
  mocks.spawn.mockReset()
  mocks.read.mockReset().mockResolvedValue(null)
  mocks.environment.mockReset().mockReturnValue({ PATH: 'trusted-path', SystemRoot: 'C:\\Windows' })
  mocks.profileCleanup.mockReset()
  mocks.profile.mockReset().mockReturnValue({ directory: path.resolve('worker-profile'), argument: `--user-data-dir=${path.resolve('worker-profile')}`, cleanup: mocks.profileCleanup })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('development acceleration manifest', () => {
  it.each(['win32', 'darwin', 'linux'])('does not inspect any user manifest in packaged builds on %s', async (platform) => {
    mocks.read.mockRejectedValue(new Error('must-not-read'))
    expect(await readAccelerationDevelopmentConfig({ isPackaged: true, platform, dataDirectory: 'invalid-even-if-present' })).toBeNull()
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.fork).not.toHaveBeenCalled()
  })

  it.each(['linux', 'unknown'])('does not enable an adapter on unsupported development %s', async (platform) => {
    expect(await readAccelerationDevelopmentConfig({ isPackaged: false, platform, dataDirectory })).toBeNull()
    expect(mocks.read).not.toHaveBeenCalled()
  })

  it.each(['win32', 'darwin'])('reads only the bounded manifest and projects paths and normalized SHA-256 on %s', async (platform) => {
    mocks.read.mockResolvedValue(JSON.stringify({ ...config, coreSha256: 'AB'.repeat(32), yaml: 'private-secret' }))
    expect(await readAccelerationDevelopmentConfig({ isPackaged: false, platform, dataDirectory })).toEqual({ ...config, coreSha256: 'ab'.repeat(32) })
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith(path.join(dataDirectory, 'acceleration-development.json'), '本机加速配置', 16 * 1024)
  })

  it('leaves an absent manifest disabled and sanitizes JSON, filesystem and manifest errors', async () => {
    expect(await readAccelerationDevelopmentConfig({ isPackaged: false, platform: 'win32', dataDirectory })).toBeNull()
    for (const source of ['private-secret', JSON.stringify({ ...config, coreSha256: 'private-secret' })]) {
      mocks.read.mockResolvedValueOnce(source)
      await expect(readAccelerationDevelopmentConfig({ isPackaged: false, platform: 'win32', dataDirectory })).rejects.toThrow(/^本机加速配置无效。$/)
    }
    mocks.read.mockRejectedValueOnce(new Error('private-secret-path'))
    await expect(readAccelerationDevelopmentConfig({ isPackaged: false, platform: 'win32', dataDirectory })).rejects.toThrow(/^本机加速配置无效。$/)
  })

  it('rejects relative, control-character and oversized paths, invalid versions and invalid digests', () => {
    for (const invalid of [
      null, [], {}, { ...config, version: 2 },
      { ...config, corePath: 'mihomo.exe' }, { ...config, profilePath: 'nodes.yaml' },
      { ...config, corePath: `${config.corePath}\n` }, { ...config, profilePath: `${config.profilePath}\0` },
      { ...config, corePath: path.resolve('x'.repeat(4097)) },
      { ...config, coreSha256: 'a'.repeat(63) }, { ...config, coreSha256: 'g'.repeat(64) },
      { ...config, profileSha256: 'a'.repeat(63) }, { ...config, profileSha256: null },
    ]) expect(() => parseAccelerationDevelopmentConfig(invalid)).toThrow(/^本机加速配置无效。$/)
    expect(() => createAccelerationDevelopmentHost({ config, dataDirectory: 'relative' })).toThrow('数据目录无效')
    expect(mocks.fork).not.toHaveBeenCalled()
  })

  it('pins an optional profile digest and accepts only the local device entitlement override', () => {
    expect(parseAccelerationDevelopmentConfig({ ...config, profileSha256: 'AB'.repeat(32) }).profileSha256).toBe('ab'.repeat(32))
    expect(parseAccelerationEntitlementSource(undefined)).toBeUndefined()
    expect(parseAccelerationEntitlementSource('local-device')).toBe('local-device')
    for (const value of [null, 'server', 'local-development', 20, {}]) {
      expect(() => parseAccelerationEntitlementSource(value)).toThrow('时长来源无效')
    }
  })
})

// 开机先问它，有记录才去读加速文件（bootstrap/acceleration.ts 的 createAccelerationHostLoader），所以它只能看数据目录下那两个文件。
describe('proxy recovery records', () => {
  it('finds none in a data directory the worker never wrote to, or one holding only its free-time ledger', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-acceleration-records-'))
    try {
      expect(await hasAccelerationProxyRecoveryRecords(root)).toBe(false)
      await fs.mkdir(accelerationDevelopmentDirectory(root))
      await fs.writeFile(path.join(accelerationDevelopmentDirectory(root), 'entitlement.json'), '{}')
      expect(await hasAccelerationProxyRecoveryRecords(root)).toBe(false)
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it.each(['', '.lock'])('finds the journal%s a proxy left behind', async (suffix) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-acceleration-records-'))
    try {
      await fs.mkdir(accelerationDevelopmentDirectory(root))
      await fs.writeFile(`${accelerationProxyJournalPath(root)}${suffix}`, '{}')
      expect(await hasAccelerationProxyRecoveryRecords(root)).toBe(true)
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  // Windows answers ENOENT for a path through a file, so only POSIX can stage a non-ENOENT failure this way.
  it.runIf(process.platform !== 'win32')('leaves anything but a clean absence to the worker', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-acceleration-records-'))
    try {
      // A file where the directory should be: lstat says ENOTDIR, not ENOENT.
      await fs.writeFile(accelerationDevelopmentDirectory(root), '')
      expect(await hasAccelerationProxyRecoveryRecords(root)).toBe(true)
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })
})

describe('development acceleration worker host', () => {
  it('spawns the fixed packaged helper through the hardened Electron entry without RunAsNode', async () => {
    const worker = new FakeWorker()
    mocks.spawn.mockReturnValue(worker)
    mocks.environment.mockImplementation(() => ({ PATH: 'trusted-path', SystemRoot: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1' }))
    const pinnedConfig = { ...config, profileSha256: 'b'.repeat(64) }
    const host = createAccelerationDevelopmentHost({ config: pinnedConfig, dataDirectory, packaged: true })
    const first = host.getAccelerationState('xm-account:1')
    const second = host.stopAcceleration('xm-account:1')
    await flush()
    expect(mocks.fork).not.toHaveBeenCalled()
    expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, ['--xingmang-acceleration-worker', `--user-data-dir=${path.resolve('worker-profile')}`], {
      detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { PATH: 'trusted-path', SystemRoot: 'C:\\Windows' },
    })
    expect(worker.sent[0]).toEqual({ id: 1, operation: 'init', config: pinnedConfig, dataDirectory, entitlementSource: 'local-device' })
    worker.respond(3, true, { phase: 'idle' })
    worker.respond(2, true, { phase: 'idle' })
    await Promise.all([first, second])
    await host.dispose()
    expect(worker.disconnect).toHaveBeenCalledOnce()
    expect(mocks.profileCleanup).not.toHaveBeenCalled()
    worker.emit('exit', 0)
    expect(mocks.profileCleanup).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails closed for an unpinned packaged profile and a failed packaged initialization', async () => {
    expect(() => createAccelerationDevelopmentHost({ config, dataDirectory, packaged: true })).toThrow('完整性校验')
    expect(mocks.spawn).not.toHaveBeenCalled()
    const worker = new FakeWorker()
    worker.autoInit = false
    mocks.spawn.mockReturnValue(worker)
    const host = createAccelerationDevelopmentHost({ config: { ...config, profileSha256: 'b'.repeat(64) }, dataDirectory, packaged: true, entitlementSource: 'local-device' })
    const failure = expect(host.getAccelerationState('xm-account:1')).rejects.toThrow('初始化未完成')
    worker.respond(1, false)
    await failure
    expect(worker.disconnect).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not replace a failed worker until it exits and gives a retry its own Electron profile', async () => {
    const firstWorker = new FakeWorker()
    firstWorker.autoInit = false
    const secondWorker = new FakeWorker()
    mocks.spawn.mockReturnValueOnce(firstWorker).mockReturnValueOnce(secondWorker)
    const secondCleanup = vi.fn()
    mocks.profile.mockReturnValueOnce({ argument: '--user-data-dir=first-profile', cleanup: mocks.profileCleanup })
      .mockReturnValueOnce({ argument: '--user-data-dir=second-profile', cleanup: secondCleanup })
    const host = createAccelerationDevelopmentHost({ config: { ...config, profileSha256: 'b'.repeat(64) }, dataDirectory, packaged: true })
    const initial = expect(host.getAccelerationState('xm-account:1')).rejects.toThrow('初始化未完成')
    firstWorker.respond(1, false)
    await initial
    await expect(host.getAccelerationState('xm-account:1')).rejects.toThrow('初始化未完成')
    expect(mocks.spawn).toHaveBeenCalledOnce()
    expect(mocks.profileCleanup).not.toHaveBeenCalled()
    firstWorker.emit('exit', 1)
    expect(mocks.profileCleanup).toHaveBeenCalledOnce()
    const retry = host.getAccelerationState('xm-account:1')
    await flush()
    firstWorker.emit('disconnect')
    firstWorker.emit('error', new Error('late old worker error'))
    firstWorker.emit('close')
    secondWorker.respond(3, true, { phase: 'idle' })
    await expect(retry).resolves.toEqual({ phase: 'idle' })
    expect(mocks.spawn.mock.calls[1][1]).toEqual(['--xingmang-acceleration-worker', '--user-data-dir=second-profile'])
    expect(secondCleanup).not.toHaveBeenCalled()
    await host.dispose()
    secondWorker.emit('exit', 0)
    expect(secondCleanup).toHaveBeenCalledOnce()
  })

  it('cleans an unstarted packaged profile and permits a later spawn attempt', async () => {
    mocks.spawn.mockImplementationOnce(() => { throw new Error('private-path') })
    const host = createAccelerationDevelopmentHost({ config: { ...config, profileSha256: 'b'.repeat(64) }, dataDirectory, packaged: true })
    await expect(host.getAccelerationState('xm-account:1')).rejects.toThrow('进程启动失败')
    expect(mocks.profileCleanup).toHaveBeenCalledOnce()
    await host.dispose()
  })

  it('forwards only known cleanup stages and isolates diagnostic callback failures', async () => {
    const worker = new FakeWorker()
    mocks.fork.mockReturnValue(worker)
    const onDiagnostic = vi.fn(() => { throw new Error('logging unavailable') })
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onDiagnostic })
    const request = host.getAccelerationState('xm-account:1')
    await flush()
    for (const stage of ['proxy-restore', 'core-stop', 'ledger-write']) {
      worker.emit('message', { type: 'acceleration-diagnostic', event: 'stop.failed', stage })
    }
    for (const message of [
      { type: 'acceleration-diagnostic', event: 'unknown', stage: 'proxy-restore' },
      { type: 'acceleration-diagnostic', event: 'stop.failed', stage: 'private-secret' },
      { type: 'acceleration-diagnostic', event: 'stop.failed', stage: 'core-stop', error: 'private-secret' },
    ]) worker.emit('message', message)
    expect(onDiagnostic.mock.calls).toEqual([['proxy-restore'], ['core-stop'], ['ledger-write']])
    worker.respond(2, true, { phase: 'idle' })
    await expect(request).resolves.toEqual({ phase: 'idle' })
    await host.dispose()
    worker.emit('exit', 0)
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'stop.failed', stage: 'core-stop' })
    expect(onDiagnostic).toHaveBeenCalledTimes(3)
  })

  it('forwards a closed proxy cause with the restore stage and a withheld startup restore', async () => {
    const worker = new FakeWorker()
    mocks.fork.mockReturnValue(worker)
    const onDiagnostic = vi.fn()
    const onRecoveryWithheld = vi.fn()
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onDiagnostic, onRecoveryWithheld })
    const request = host.getAccelerationState('xm-account:1')
    await flush()
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'stop.failed', stage: 'proxy-restore', cause: 'declined' })
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'stop.failed', stage: 'proxy-restore', cause: 'private-secret' })
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'recover.withheld', stage: 'deferred' })
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'recover.withheld', stage: 'private-secret' })
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'recover.withheld', stage: 'declined', cause: 'declined' })
    expect(onDiagnostic.mock.calls).toEqual([['proxy-restore', 'declined']])
    expect(onRecoveryWithheld.mock.calls).toEqual([['deferred']])
    worker.respond(2, true, { phase: 'idle' })
    await expect(request).resolves.toEqual({ phase: 'idle' })
  })

  // A customer's Mac raised a new password dialog for every helper the host
  // relaunched after the first refusal (2026-10-18).
  it('relaunches quietly after a failed recovery until the user clicks start or stop', async () => {
    const workers = [new FakeWorker(), new FakeWorker(), new FakeWorker()]
    for (const worker of workers.slice(0, 2)) worker.autoInit = false
    for (const worker of workers) mocks.fork.mockReturnValueOnce(worker)
    const onHelperFailure = vi.fn()
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onHelperFailure })
    function init(worker: FakeWorker) { return worker.sent.find((message) => message.operation === 'init')! }
    function refuse(worker: FakeWorker) {
      worker.emit('message', { id: init(worker).id, ok: false, reason: 'proxy-declined', cause: 'declined' })
    }
    const first = host.getAccelerationState('xm-account:1').catch((error: unknown) => error)
    await flush()
    expect(init(workers[0]).quietRecovery).toBeUndefined()
    refuse(workers[0])
    const failure = await first as Error & { accelerationReason?: string; proxyCause?: string }
    expect([failure.accelerationReason, failure.proxyCause]).toEqual(['proxy-declined', 'declined'])
    expect(onHelperFailure.mock.calls[0][0]).toBe('proxy-declined')
    workers[0].emit('exit', 0)
    const second = host.getAccelerationState('xm-account:1').catch((error: unknown) => error)
    await flush()
    expect(init(workers[1]).quietRecovery).toBe(true)
    refuse(workers[1])
    await second
    workers[1].emit('exit', 0)
    const start = host.startAcceleration('xm-account:1', 'system-proxy')
    await flush()
    expect(init(workers[2]).quietRecovery).toBeUndefined()
    const startRequest = workers[2].sent.find((message) => message.operation === 'start')!
    workers[2].respond(Number(startRequest.id), true, { phase: 'active' })
    await expect(start).resolves.toEqual({ phase: 'active' })
  })

  it('forwards only known start stages and never the worker\u2019s own error text', async () => {
    const worker = new FakeWorker()
    mocks.fork.mockReturnValue(worker)
    const onStartDiagnostic = vi.fn(() => { throw new Error('logging unavailable') })
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onStartDiagnostic })
    const request = host.getAccelerationState('xm-account:1')
    await flush()
    for (const stage of Object.keys(accelerationStartFailureDescriptions)) {
      worker.emit('message', { type: 'acceleration-diagnostic', event: 'start.failed', stage })
    }
    for (const message of [
      { type: 'acceleration-diagnostic', event: 'start.failed', stage: 'private-secret' },
      { type: 'acceleration-diagnostic', event: 'start.failed', stage: 'proxy-restore' },
      { type: 'acceleration-diagnostic', event: 'start.failed', stage: 'core-launch', error: 'private-secret' },
    ]) worker.emit('message', message)
    expect(onStartDiagnostic.mock.calls.flat()).toEqual(Object.keys(accelerationStartFailureDescriptions))
    worker.respond(2, true, { phase: 'idle' })
    await expect(request).resolves.toEqual({ phase: 'idle' })
    await host.dispose()
  })

  it('forwards only known conflict kinds with an explicit user decision', async () => {
    const worker = new FakeWorker()
    mocks.fork.mockReturnValue(worker)
    const onConflictDiagnostic = vi.fn(() => { throw new Error('logging unavailable') })
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onConflictDiagnostic })
    const request = host.getAccelerationState('xm-account:1')
    await flush()
    for (const kind of accelerationConflictKinds) {
      worker.emit('message', { type: 'acceleration-diagnostic', event: 'start.conflict', stage: kind, ignored: false })
    }
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'start.conflict', stage: 'system-proxy', ignored: true })
    for (const message of [
      { type: 'acceleration-diagnostic', event: 'start.conflict', stage: 'private-secret', ignored: false },
      { type: 'acceleration-diagnostic', event: 'start.conflict', stage: 'core-stop', ignored: false },
      // A decision the worker did not state is not a decision to record.
      { type: 'acceleration-diagnostic', event: 'start.conflict', stage: 'system-proxy' },
      { type: 'acceleration-diagnostic', event: 'start.conflict', stage: 'system-proxy', ignored: 'yes' },
      { type: 'acceleration-diagnostic', event: 'start.conflict', stage: 'system-proxy', ignored: false, error: 'private-secret' },
    ]) worker.emit('message', message)
    expect(onConflictDiagnostic.mock.calls).toEqual([
      ...accelerationConflictKinds.map((kind) => [kind, false]), ['system-proxy', true],
    ])
    worker.respond(2, true, { phase: 'idle' })
    await expect(request).resolves.toEqual({ phase: 'idle' })
    await host.dispose()
  })

  it('sends the user override to the worker only when it was given', async () => {
    const { worker, host } = setup()
    const pending = [
      host.startAcceleration('xm-account:1', 'system-proxy', 'line-1').catch(() => undefined),
    ]
    await flush()
    pending.push(host.startAcceleration('xm-account:1', 'system-proxy', 'line-1', true).catch(() => undefined))
    await flush()
    expect(worker.sent.map((message) => message.ignoreConflicts)).toEqual([undefined, undefined, true])
    expect(Object.keys(worker.sent[1])).not.toContain('ignoreConflicts')
    await host.dispose().catch(() => undefined)
    await Promise.all(pending)
  })

  it('keeps the two diagnostic events apart', async () => {
    const worker = new FakeWorker()
    mocks.fork.mockReturnValue(worker)
    const onDiagnostic = vi.fn()
    const onStartDiagnostic = vi.fn()
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onDiagnostic, onStartDiagnostic })
    const request = host.getAccelerationState('xm-account:1')
    await flush()
    // 'ledger-write' is a member of both sets, so only the event name decides.
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'start.failed', stage: 'ledger-write' })
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'stop.failed', stage: 'ledger-write' })
    expect(onStartDiagnostic.mock.calls).toEqual([['ledger-write']])
    expect(onDiagnostic.mock.calls).toEqual([['ledger-write']])
    worker.respond(2, true, { phase: 'idle' })
    await expect(request).resolves.toEqual({ phase: 'idle' })
    await host.dispose()
  })

  it('reports an unexpected core exit only as the closed event name', async () => {
    const worker = new FakeWorker()
    mocks.fork.mockReturnValue(worker)
    const onRuntimeExited = vi.fn()
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onRuntimeExited })
    const request = host.getAccelerationState('xm-account:1')
    await flush()
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'runtime.exited', stage: 'private-path' })
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'runtime.exited', detail: 'private-path' })
    expect(onRuntimeExited).not.toHaveBeenCalled()
    worker.emit('message', { type: 'acceleration-diagnostic', event: 'runtime.exited' })
    expect(onRuntimeExited).toHaveBeenCalledOnce()
    worker.respond(2, true, { phase: 'idle' })
    await request
    await host.dispose()
  })

  it('relaunches a helper that was killed after a connect so the new one restores the network', async () => {
    const first = new FakeWorker()
    const second = new FakeWorker()
    mocks.fork.mockReturnValueOnce(first).mockReturnValueOnce(second)
    const onHelperExited = vi.fn()
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onHelperExited })
    const start = host.startAcceleration('xm-account:1', 'system-proxy')
    await flush()
    first.respond(2, true, { phase: 'active' })
    await start
    first.connected = false
    first.emit('exit', null)
    first.emit('close', null)
    await flush()
    // 新拉起的那一个只做初始化，初始化就是它还原网络设置的那一步；不重连加速。
    expect(mocks.fork).toHaveBeenCalledTimes(2)
    expect(second.sent.map((message) => message.operation)).toEqual(['init'])
    await flush()
    expect(onHelperExited.mock.calls).toEqual([[true]])
    await host.dispose()
  })

  it('reports a relaunch that could not restore and never chains another relaunch', async () => {
    const first = new FakeWorker()
    const second = new FakeWorker()
    second.autoInit = false
    mocks.fork.mockReturnValueOnce(first).mockReturnValueOnce(second)
    const onHelperExited = vi.fn()
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onHelperExited })
    const start = host.startAcceleration('xm-account:1', 'system-proxy')
    await flush()
    first.respond(2, true, { phase: 'active' })
    await start
    first.connected = false
    first.emit('exit', null)
    await flush()
    second.respond(3, false)
    await flush()
    await flush()
    expect(onHelperExited.mock.calls).toEqual([[false]])
    // 失败的那一个被要求退出（它自己会再试着还原），它的退出不再触发重拉。
    expect(second.disconnect).toHaveBeenCalledOnce()
    second.emit('exit', 0)
    await flush()
    expect(mocks.fork).toHaveBeenCalledTimes(2)
    await host.dispose()
  })

  it('does not relaunch a helper that never connected, was asked to leave, or exited during shutdown', async () => {
    const onHelperExited = vi.fn()
    const idle = new FakeWorker()
    mocks.fork.mockReturnValueOnce(idle)
    const host = createAccelerationDevelopmentHost({ config, dataDirectory, onHelperExited })
    const read = host.getAccelerationState('xm-account:1')
    await flush()
    idle.respond(2, true, { phase: 'idle' })
    await read
    idle.connected = false
    idle.emit('exit', null)
    await flush()
    expect(mocks.fork).toHaveBeenCalledTimes(1)

    const active = new FakeWorker()
    mocks.fork.mockReturnValueOnce(active)
    const start = host.startAcceleration('xm-account:1', 'system-proxy')
    await flush()
    active.respond(4, true, { phase: 'active' })
    await start
    await host.dispose()
    active.emit('exit', 0)
    await flush()
    expect(mocks.fork).toHaveBeenCalledTimes(2)
    expect(onHelperExited).not.toHaveBeenCalled()
  })

  it('forwards sleep and wake only to a helper that is already running', async () => {
    const worker = new FakeWorker()
    mocks.fork.mockReturnValue(worker)
    const host = createAccelerationDevelopmentHost({ config, dataDirectory })
    // 没在跑就不为一次睡眠把辅助进程拉起来。
    await host.suspend()
    await host.resume()
    expect(mocks.fork).not.toHaveBeenCalled()
    const read = host.getAccelerationState('xm-account:1')
    await flush()
    worker.respond(2, true, { phase: 'active' })
    await read
    const suspend = host.suspend()
    await flush()
    worker.respond(3, true)
    await suspend
    const resume = host.resume()
    await flush()
    worker.respond(4, true)
    await resume
    expect(worker.sent.map((message) => message.operation)).toEqual(['init', 'get', 'suspend', 'resume'])
    expect(worker.sent[2]).toEqual({ id: 3, operation: 'suspend' })
    await host.dispose()
  })

  it('lazily forks a hidden Node worker with a trusted environment and sends paths without YAML content', async () => {
    const { worker, host } = setup(undefined, { yaml: 'private-secret', nodes: [{ password: 'private-secret' }] })
    expect(mocks.fork).not.toHaveBeenCalled()
    const request = host.startAcceleration('xm-account:1', 'system-proxy')
    await flush()
    expect(mocks.fork).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('acceleration-development-worker.js'), [], {
      execPath: process.execPath, execArgv: [], detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { PATH: 'trusted-path', SystemRoot: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' },
    })
    expect(worker.sent).toEqual([
      { id: 1, operation: 'init', config, dataDirectory },
      { id: 2, operation: 'start', scope: 'xm-account:1', mode: 'system-proxy' },
    ])
    expect(JSON.stringify(worker.sent)).not.toContain('private-secret')
    expect(mocks.read).not.toHaveBeenCalled()
    worker.respond(2, true, { scope: 'xm-account:1', phase: 'active' })
    expect(await request).toEqual({ scope: 'xm-account:1', phase: 'active' })
    await host.dispose()
    expect(worker.disconnect).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shares one initialization across concurrent calls and matches responses by request id', async () => {
    const { worker, host } = setup()
    const first = host.getAccelerationState('xm-account:1')
    const second = host.stopAcceleration('xm-account:1')
    await flush()
    expect(mocks.fork).toHaveBeenCalledOnce()
    expect(worker.sent.map((message) => message.operation)).toEqual(['init', 'get', 'stop'])
    worker.respond(3, true, { phase: 'idle' })
    worker.respond(2, true, { phase: 'active' })
    expect(await first).toEqual({ phase: 'active' })
    expect(await second).toEqual({ phase: 'idle' })
    expect(vi.getTimerCount()).toBe(0)
    await host.dispose()
  })

  it('forwards redemption to the worker and preserves duplicate results without granting locally', async () => {
    const { worker, host } = setup()
    const first = host.redeemAccelerationCode!('xm-account:1', accelerationBonusCode)
    const second = host.redeemAccelerationCode!('xm-account:1', accelerationBonusCode)
    await flush()
    expect(mocks.fork).toHaveBeenCalledOnce()
    expect(worker.sent.slice(1)).toEqual([
      { id: 2, operation: 'redeem-code', scope: 'xm-account:1', code: accelerationBonusCode },
      { id: 3, operation: 'redeem-code', scope: 'xm-account:1', code: accelerationBonusCode },
    ])
    const granted = { status: 'redeemed', addedSeconds: 600, state: { scope: 'xm-account:1', totalSeconds: 1800 } }
    const duplicate = { ...granted, status: 'already-redeemed', addedSeconds: 0 }
    worker.respond(3, true, duplicate)
    worker.respond(2, true, granted)
    await expect(first).resolves.toEqual(granted)
    await expect(second).resolves.toEqual(duplicate)
    const failed = expect(host.redeemAccelerationCode!('xm-account:1', accelerationBonusCode)).rejects.toThrow(/^本机加速操作未完成，请重新检查线路。$/)
    await flush()
    worker.respond(4, false, { error: 'private-ledger-path', code: accelerationBonusCode })
    await failed
    await host.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['disconnect', 'error', 'exit'])('rejects every pending request immediately on worker %s', async (event) => {
    const { worker, host } = setup()
    const result = Promise.allSettled([host.getAccelerationState('xm-account:1'), host.getAccelerationState('xm-account:1')])
    await flush()
    if (event === 'exit' || event === 'disconnect') worker.connected = false
    worker.emit(event, event === 'error' ? new Error('private-worker-secret') : 1)
    for (const response of await result) {
      expect(response.status).toBe('rejected')
      if (response.status === 'rejected') expect(response.reason.message).toBe('本机加速进程已断开，请重新打开软件。')
    }
    expect(vi.getTimerCount()).toBe(0)
    worker.respond(2, true, { stale: true })
    expect(vi.getTimerCount()).toBe(0)
    if (event === 'error') expect(worker.disconnect).toHaveBeenCalledOnce()
  })

  it.each(['throw', 'callback'])('sanitizes send %s failures, clears pending timers and disconnects for cleanup', async (kind) => {
    const { worker, host } = setup()
    const initial = host.getAccelerationState('xm-account:1')
    await flush()
    worker.respond(2, true, {})
    await initial
    worker.send.mockImplementationOnce((_message, callback) => {
      if (kind === 'throw') throw new Error('private-send-secret')
      callback(new Error('private-send-secret'))
      return false
    })
    await expect(host.startAcceleration('xm-account:1', 'system-proxy')).rejects.toThrow(/^本机加速进程通信失败。$/)
    expect(worker.disconnect).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disconnects on timeout so the worker can restore network and rejects all outstanding calls', async () => {
    const { worker, host } = setup()
    const results = Promise.allSettled([host.startAcceleration('xm-account:1', 'system-proxy'), host.getAccelerationState('xm-account:1')])
    await flush()
    await vi.advanceTimersByTimeAsync(90_000)
    expect((await results).map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(worker.disconnect).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disconnects after rejected initialization even when dispose is retried', async () => {
    const worker = new FakeWorker()
    worker.autoInit = false
    const { host } = setup(worker)
    const request = host.getAccelerationState('xm-account:1')
    const rejected = expect(request).rejects.toThrow(/^本机加速进程初始化未完成。$/)
    worker.respond(1, false, { error: 'private-init-secret' })
    await rejected
    expect(worker.disconnect).toHaveBeenCalledOnce()
    await expect(host.dispose()).rejects.toThrow('初始化未完成')
    await expect(host.dispose()).rejects.toThrow('初始化未完成')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disconnects without hanging indefinitely when dispose is called while init never settles', async () => {
    const worker = new FakeWorker()
    worker.autoInit = false
    const { host } = setup(worker)
    const pending = host.getAccelerationState('xm-account:1')
    const settled = expect(pending).rejects.toThrow()
    const disposal = host.dispose()
    await vi.advanceTimersByTimeAsync(1_500)
    await disposal
    expect(worker.disconnect).toHaveBeenCalledOnce()
    worker.emit('disconnect')
    await settled
  })

  it('disconnects after a failed dispose response to trigger independent worker recovery retries', async () => {
    const { worker, host } = setup()
    const initial = host.getAccelerationState('xm-account:1')
    await flush()
    worker.respond(2, true, {})
    await initial
    worker.autoDispose = false
    const disposal = host.dispose()
    const result = expect(disposal).rejects.toThrow(/^本机加速操作未完成，请重新检查线路。$/)
    await flush()
    worker.respond(3, false, { error: 'private-cleanup-secret' })
    await result
    expect(worker.disconnect).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await expect(host.startAcceleration('xm-account:1', 'system-proxy')).rejects.toThrow('服务已关闭')
  })

  it('ignores malformed or unknown messages and sanitizes errors returned for known requests', async () => {
    const { worker, host } = setup()
    const pending = host.getAccelerationState('xm-account:1')
    const result = expect(pending).rejects.toThrow(/^本机加速操作未完成，请重新检查线路。$/)
    await flush()
    for (const message of [null, [], { id: '2', ok: true }, { id: 200, ok: true }]) worker.emit('message', message)
    expect(vi.getTimerCount()).toBe(1)
    worker.respond(2, false, { error: 'private-error-secret' })
    await result
    expect(vi.getTimerCount()).toBe(0)
    await host.dispose()
  })

  it('recovers a proxy lease left by a crash without waiting for an account scope', async () => {
    vi.useRealTimers()
    // A crash while acceleration was on leaves the machine pointing at a dead
    // local port. Signing in is impossible until the worker replays its
    // journal, so no scoped request can ever be the thing that triggers it.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-acceleration-recover-test-'))
    try {
      await fs.mkdir(accelerationDevelopmentDirectory(directory))
      await fs.writeFile(accelerationProxyJournalPath(directory), '{}')
      const worker = new FakeWorker()
      mocks.fork.mockReturnValue(worker)
      const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory })
      await host.recover()
      expect(mocks.fork).toHaveBeenCalledOnce()
      expect(worker.sent).toEqual([{ id: 1, operation: 'init', config, dataDirectory: directory }])
      // A later scoped request must join the same worker, not start a second one.
      const request = host.getAccelerationState('xm-account:1')
      await flush()
      worker.respond(2, true, { phase: 'idle' })
      expect(await request).toEqual({ phase: 'idle' })
      expect(mocks.fork).toHaveBeenCalledOnce()
      await host.dispose()
    } finally { await fs.rm(directory, { recursive: true, force: true }) }
  })

  it('reports a failed startup recovery and disconnects so the worker retries its own cleanup', async () => {
    vi.useRealTimers()
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-acceleration-recover-test-'))
    try {
      await fs.mkdir(accelerationDevelopmentDirectory(directory))
      await fs.writeFile(accelerationProxyJournalPath(directory), '{}')
      const worker = new FakeWorker()
      worker.autoInit = false
      mocks.fork.mockReturnValue(worker)
      const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory })
      const recovery = host.recover()
      while (worker.sent.length === 0) await delay(1)
      worker.respond(1, false)
      await expect(recovery).rejects.toThrow(/^本机加速进程初始化未完成。$/)
      expect(worker.disconnect).toHaveBeenCalledOnce()
    } finally { await fs.rm(directory, { recursive: true, force: true }) }
  })

  it('starts no worker on a machine that never took a proxy lease', async () => {
    const { host } = setup()
    await host.recover()
    expect(mocks.fork).not.toHaveBeenCalled()
    await host.dispose()
  })

  it('starts no worker when only the free-time ledger is left in the helper directory', async () => {
    vi.useRealTimers()
    // A state read after signing in creates the directory and the ledger; that
    // alone must not pull a whole helper up on every later launch.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-acceleration-recover-test-'))
    try {
      await fs.mkdir(accelerationDevelopmentDirectory(directory))
      await fs.writeFile(path.join(accelerationDevelopmentDirectory(directory), 'trial-ledger.json'), '{}')
      const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory })
      await host.recover()
      expect(mocks.fork).not.toHaveBeenCalled()
      await host.dispose()
    } finally { await fs.rm(directory, { recursive: true, force: true }) }
  })

  it('recovers when only the Windows lease beside the journal is left', async () => {
    vi.useRealTimers()
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-acceleration-recover-test-'))
    try {
      await fs.mkdir(accelerationDevelopmentDirectory(directory))
      await fs.writeFile(`${accelerationProxyJournalPath(directory)}.lock`, '{}')
      mocks.fork.mockReturnValue(new FakeWorker())
      const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory })
      await host.recover()
      expect(mocks.fork).toHaveBeenCalledOnce()
      await host.dispose()
    } finally { await fs.rm(directory, { recursive: true, force: true }) }
  })

  describe('proxy recovery retries', () => {
    // setImmediate is not faked, so this lets real lstat calls finish while the
    // retry delays stay under the test's control. The host only reaches each
    // step, and schedules the next retry delay, after a real lstat has come
    // back, so waiting for that step must not give up after a fixed number of
    // turns: on a busy runner a capped wait fell through, the next advance ran
    // before that timer existed, and the last attempt never fired. A real hang
    // still fails on the test timeout.
    async function until(condition: () => boolean) {
      while (!condition()) await new Promise<void>((resolve) => setImmediate(resolve))
    }
    // Only for checking that nothing more happens; it asserts no state of its own.
    async function settle() {
      for (let round = 0; round < 200; round += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    }
    async function withJournal(run: (directory: string) => Promise<void>) {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-acceleration-retry-test-'))
      try {
        await fs.mkdir(accelerationDevelopmentDirectory(directory))
        await fs.writeFile(accelerationProxyJournalPath(directory), '{}')
        await run(directory)
      } finally { await fs.rm(directory, { recursive: true, force: true }) }
    }

    it('retries a startup recovery whose helper could not be launched', async () => {
      await withJournal(async (directory) => {
        const onProxyRecoveryRetry = vi.fn()
        const worker = new FakeWorker()
        mocks.fork.mockImplementationOnce(() => { throw new Error('spawn blocked') }).mockReturnValue(worker)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onProxyRecoveryRetry })
        await expect(host.recover()).rejects.toThrow(/^本机加速进程启动失败。$/)
        expect(mocks.fork).toHaveBeenCalledOnce()
        await vi.advanceTimersByTimeAsync(accelerationProxyRecoveryRetryDelaysMs[0])
        await until(() => onProxyRecoveryRetry.mock.calls.length > 0)
        expect(mocks.fork).toHaveBeenCalledTimes(2)
        expect(worker.sent.map((message) => message.operation)).toEqual(['init'])
        expect(onProxyRecoveryRetry.mock.calls).toEqual([[1, true]])
        // Recovered: nothing else is scheduled.
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        await settle()
        expect(mocks.fork).toHaveBeenCalledTimes(2)
        await host.dispose()
      })
    })

    it('retries after a recovery helper exits before answering its initialization', async () => {
      await withJournal(async (directory) => {
        const onProxyRecoveryRetry = vi.fn()
        const crashed = new FakeWorker()
        crashed.autoInit = false
        const healthy = new FakeWorker()
        mocks.fork.mockReturnValueOnce(crashed).mockReturnValueOnce(healthy)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onProxyRecoveryRetry })
        const recovery = host.recover()
        await until(() => crashed.sent.length > 0)
        crashed.connected = false
        crashed.emit('exit', null)
        await expect(recovery).rejects.toThrow(/^本机加速进程初始化未完成。$/)
        await vi.advanceTimersByTimeAsync(accelerationProxyRecoveryRetryDelaysMs[0])
        await until(() => onProxyRecoveryRetry.mock.calls.length > 0)
        expect(mocks.fork).toHaveBeenCalledTimes(2)
        expect(onProxyRecoveryRetry.mock.calls).toEqual([[1, true]])
        await host.dispose()
      })
    })

    it('does not launch a new helper while the failed one is still restoring on its way out', async () => {
      await withJournal(async (directory) => {
        const onProxyRecoveryRetry = vi.fn()
        const failing = new FakeWorker()
        failing.autoInit = false
        mocks.fork.mockReturnValueOnce(failing)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onProxyRecoveryRetry })
        const recovery = host.recover()
        await until(() => failing.sent.length > 0)
        failing.respond(1, false)
        await expect(recovery).rejects.toThrow(/^本机加速进程初始化未完成。$/)
        expect(failing.disconnect).toHaveBeenCalledOnce()
        // It has not exited yet: the retry counts as failed and forks nothing.
        await vi.advanceTimersByTimeAsync(accelerationProxyRecoveryRetryDelaysMs[0])
        await until(() => onProxyRecoveryRetry.mock.calls.length > 0)
        expect(onProxyRecoveryRetry.mock.calls).toEqual([[1, false]])
        expect(mocks.fork).toHaveBeenCalledOnce()
        const healthy = new FakeWorker()
        mocks.fork.mockReturnValueOnce(healthy)
        failing.emit('exit', 0)
        await vi.advanceTimersByTimeAsync(accelerationProxyRecoveryRetryDelaysMs[1])
        await until(() => onProxyRecoveryRetry.mock.calls.length > 1)
        expect(onProxyRecoveryRetry.mock.calls).toEqual([[1, false], [2, true]])
        expect(mocks.fork).toHaveBeenCalledTimes(2)
        await host.dispose()
      })
    })

    it('gives up after a bounded number of attempts and leaves the recovery record in place', async () => {
      await withJournal(async (directory) => {
        const onProxyRecoveryRetry = vi.fn()
        mocks.fork.mockImplementation(() => { throw new Error('spawn blocked') })
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onProxyRecoveryRetry })
        await expect(host.recover()).rejects.toThrow(/^本机加速进程启动失败。$/)
        for (const [index, delayMs] of accelerationProxyRecoveryRetryDelaysMs.entries()) {
          await vi.advanceTimersByTimeAsync(delayMs)
          await until(() => onProxyRecoveryRetry.mock.calls.length > index)
        }
        const attempts = accelerationProxyRecoveryRetryDelaysMs.length
        expect(onProxyRecoveryRetry.mock.calls).toEqual(Array.from({ length: attempts }, (_, index) => [index + 1, false]))
        expect(mocks.fork).toHaveBeenCalledTimes(attempts + 1)
        await vi.advanceTimersByTimeAsync(60 * 60_000)
        await settle()
        expect(mocks.fork).toHaveBeenCalledTimes(attempts + 1)
        expect(vi.getTimerCount()).toBe(0)
        // The worker owns the record; the host never deletes it, so the next
        // launch (or the support script) can still restore the network.
        await expect(fs.readFile(accelerationProxyJournalPath(directory), 'utf8')).resolves.toBe('{}')
        await host.dispose()
      })
    })

    it('stops retrying once the recovery record is gone', async () => {
      await withJournal(async (directory) => {
        const onProxyRecoveryRetry = vi.fn()
        mocks.fork.mockImplementation(() => { throw new Error('spawn blocked') })
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onProxyRecoveryRetry })
        await expect(host.recover()).rejects.toThrow(/^本机加速进程启动失败。$/)
        await fs.rm(accelerationProxyJournalPath(directory))
        await vi.advanceTimersByTimeAsync(accelerationProxyRecoveryRetryDelaysMs[0])
        await settle()
        expect(mocks.fork).toHaveBeenCalledOnce()
        expect(onProxyRecoveryRetry).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
        await host.dispose()
      })
    })

    it('cancels a pending retry on shutdown', async () => {
      await withJournal(async (directory) => {
        mocks.fork.mockImplementation(() => { throw new Error('spawn blocked') })
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory })
        await expect(host.recover()).rejects.toThrow(/^本机加速进程启动失败。$/)
        expect(vi.getTimerCount()).toBe(1)
        await host.dispose()
        expect(vi.getTimerCount()).toBe(0)
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        await settle()
        expect(mocks.fork).toHaveBeenCalledOnce()
      })
    })

    it('keeps retrying after a crash relaunch could not restore the network', async () => {
      await withJournal(async (directory) => {
        const onHelperExited = vi.fn()
        const onProxyRecoveryRetry = vi.fn()
        const first = new FakeWorker()
        const second = new FakeWorker()
        second.autoInit = false
        const third = new FakeWorker()
        mocks.fork.mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(third)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onHelperExited, onProxyRecoveryRetry })
        const start = host.startAcceleration('xm-account:1', 'system-proxy')
        await until(() => first.sent.length > 1)
        first.respond(2, true, { phase: 'active' })
        await start
        first.connected = false
        first.emit('exit', null)
        await until(() => second.sent.length > 0)
        second.respond(3, false)
        await until(() => onHelperExited.mock.calls.length > 0)
        expect(onHelperExited.mock.calls).toEqual([[false]])
        second.emit('exit', 0)
        await vi.advanceTimersByTimeAsync(accelerationProxyRecoveryRetryDelaysMs[0])
        await until(() => onProxyRecoveryRetry.mock.calls.length > 0)
        expect(onProxyRecoveryRetry.mock.calls).toEqual([[1, true]])
        expect(third.sent.map((message) => message.operation)).toEqual(['init'])
        await host.dispose()
      })
    })
  })

  // 2026-10-25 客户 Mac：「现在重开」后上一个星芒还在改回网络设置（等电脑密码），新的这一个拉起的辅助进程
  // 初始化报「另一实例」，加速页上就让刚重开过的人「完全退出后重新打开」。
  describe('waiting for the previous instance to hand the network settings back', () => {
    async function until(condition: () => boolean) {
      while (!condition()) await new Promise<void>((resolve) => setImmediate(resolve))
    }
    async function settle() {
      for (let round = 0; round < 200; round += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    }
    async function withJournal(run: (directory: string) => Promise<void>) {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-acceleration-owner-test-'))
      try {
        await fs.mkdir(accelerationDevelopmentDirectory(directory))
        await fs.writeFile(accelerationProxyJournalPath(directory), '{}')
        await run(directory)
      } finally { await fs.rm(directory, { recursive: true, force: true }) }
    }
    function ownedWorker() {
      const worker = new FakeWorker()
      worker.autoInit = false
      return worker
    }
    function answerOwned(worker: FakeWorker) {
      const init = worker.sent.find((message) => message.operation === 'init')
      worker.emit('message', { id: init?.id, ok: false, reason: 'proxy-owned', cause: 'busy' })
    }
    // 等宿主排好下一眼再拨一秒：它每一眼之后要先真读一次恢复记录（lstat 不受假时钟管），拨早了就错开了。
    async function tick() {
      await until(() => vi.getTimerCount() > 0)
      await vi.advanceTimersByTimeAsync(1_000)
    }

    it('takes over as soon as the previous instance has restored the settings, and the waiting requests join it', async () => {
      await withJournal(async (directory) => {
        const onPreviousOwnerWait = vi.fn()
        const onHelperFailure = vi.fn()
        const owned = ownedWorker()
        const healthy = new FakeWorker()
        mocks.fork.mockReturnValueOnce(owned).mockReturnValueOnce(healthy)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onPreviousOwnerWait, onHelperFailure })
        const recovery = host.recover()
        await until(() => owned.sent.length > 0)
        const state = host.getAccelerationState('xm-account:1')
        answerOwned(owned)
        await settle()
        expect(owned.disconnect).toHaveBeenCalledOnce()
        expect(onHelperFailure.mock.calls.map(([reason]) => reason)).toEqual(['proxy-owned'])
        // 那一个改回去了、记录没了，刚才失败的这个也退了：下一眼就接手。
        await fs.rm(accelerationProxyJournalPath(directory))
        owned.emit('exit', 0)
        await tick()
        await until(() => mocks.fork.mock.calls.length === 2)
        await recovery
        await until(() => healthy.sent.length > 1)
        healthy.respond(Number(healthy.sent[1].id), true, { phase: 'idle' })
        await expect(state).resolves.toEqual({ phase: 'idle' })
        expect(onPreviousOwnerWait.mock.calls).toEqual([[true, 1_000]])
        expect(mocks.fork).toHaveBeenCalledTimes(2)
        await host.dispose()
        expect(vi.getTimerCount()).toBe(0)
      })
    })

    it('says it is waiting for the previous instance only for as long as it waits', async () => {
      await withJournal(async (directory) => {
        const owned = ownedWorker()
        const healthy = new FakeWorker()
        mocks.fork.mockReturnValueOnce(owned).mockReturnValueOnce(healthy)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory })
        expect(host.awaitingPreviousOwner()).toBe(false)
        const recovery = host.recover()
        await until(() => owned.sent.length > 0)
        // An ordinary launch is not the half-minute wait.
        expect(host.awaitingPreviousOwner()).toBe(false)
        answerOwned(owned)
        await settle()
        expect(host.awaitingPreviousOwner()).toBe(true)
        await fs.rm(accelerationProxyJournalPath(directory))
        owned.emit('exit', 0)
        await tick()
        await until(() => mocks.fork.mock.calls.length === 2)
        await recovery
        expect(host.awaitingPreviousOwner()).toBe(false)
        await host.dispose()
      })
    })

    it('stops saying it waits once it gives up', async () => {
      await withJournal(async (directory) => {
        const owned = ownedWorker()
        mocks.fork.mockReturnValueOnce(owned)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory })
        const recovery = host.recover().catch((error: unknown) => error)
        await until(() => owned.sent.length > 0)
        answerOwned(owned)
        await settle()
        expect(host.awaitingPreviousOwner()).toBe(true)
        owned.emit('exit', 0)
        await host.dispose()
        await recovery
        expect(host.awaitingPreviousOwner()).toBe(false)
      })
    })

    it('never launches a new helper while the one that failed is still on its way out', async () => {
      await withJournal(async (directory) => {
        const owned = ownedWorker()
        mocks.fork.mockReturnValueOnce(owned).mockReturnValueOnce(new FakeWorker())
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory })
        const recovery = host.recover()
        await until(() => owned.sent.length > 0)
        answerOwned(owned)
        await fs.rm(accelerationProxyJournalPath(directory))
        for (let second = 0; second < 6; second += 1) await tick()
        await settle()
        expect(mocks.fork).toHaveBeenCalledOnce()
        owned.emit('exit', 0)
        await tick()
        await until(() => mocks.fork.mock.calls.length === 2)
        await recovery
        await host.dispose()
      })
    })

    it('tries again at each checkpoint while the record stays, then gives up after half a minute', async () => {
      await withJournal(async (directory) => {
        const onPreviousOwnerWait = vi.fn()
        const workers = [ownedWorker(), ownedWorker(), ownedWorker(), ownedWorker()]
        for (const worker of workers) mocks.fork.mockReturnValueOnce(worker)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onPreviousOwnerWait })
        const recovery = host.recover().catch((error: unknown) => error)
        await until(() => mocks.fork.mock.calls.length > 0)
        const launchedAt: number[] = []
        let elapsed = 0
        for (let attempt = 0; attempt < workers.length; attempt += 1) {
          while (mocks.fork.mock.calls.length <= attempt) {
            await tick()
            elapsed += 1_000
            await until(() => mocks.fork.mock.calls.length > attempt || vi.getTimerCount() > 0)
          }
          launchedAt.push(elapsed)
          await until(() => workers[attempt].sent.length > 0)
          answerOwned(workers[attempt])
          await settle()
          workers[attempt].emit('exit', 0)
        }
        const failure = await recovery
        expect(launchedAt).toEqual([0, ...accelerationPreviousOwnerRetryAtMs])
        expect((failure as { accelerationReason?: string }).accelerationReason).toBe('proxy-owned')
        expect(onPreviousOwnerWait.mock.calls).toEqual([[false, 30_000]])
        await host.dispose()
      })
    })

    it('does not wait on any other kind of failure', async () => {
      await withJournal(async (directory) => {
        const onPreviousOwnerWait = vi.fn()
        const failing = ownedWorker()
        mocks.fork.mockReturnValueOnce(failing)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onPreviousOwnerWait })
        const recovery = host.recover()
        await until(() => failing.sent.length > 0)
        failing.emit('message', { id: 1, ok: false, reason: 'proxy-restore', cause: 'configuration' })
        await expect(recovery).rejects.toThrow(/^本机加速进程初始化未完成。$/)
        expect(onPreviousOwnerWait).not.toHaveBeenCalled()
        failing.emit('exit', 0)
        await host.dispose()
      })
    })

    it('stops waiting when the app quits', async () => {
      await withJournal(async (directory) => {
        const onPreviousOwnerWait = vi.fn()
        const owned = ownedWorker()
        mocks.fork.mockReturnValueOnce(owned)
        const host = createAccelerationDevelopmentHost({ config, dataDirectory: directory, onPreviousOwnerWait })
        const recovery = host.recover().catch((error: unknown) => error)
        await until(() => owned.sent.length > 0)
        answerOwned(owned)
        await settle()
        owned.emit('exit', 0)
        await host.dispose()
        expect(((await recovery) as { accelerationReason?: string }).accelerationReason).toBe('proxy-owned')
        expect(vi.getTimerCount()).toBe(0)
        await vi.advanceTimersByTimeAsync(60_000)
        await settle()
        expect(mocks.fork).toHaveBeenCalledOnce()
        expect(onPreviousOwnerWait).not.toHaveBeenCalled()
      })
    })
  })

  it('sanitizes fork exceptions and can dispose an unused host without spawning anything', async () => {
    const { host } = setup()
    mocks.fork.mockImplementationOnce(() => { throw new Error('private-executable-path') })
    await expect(host.getAccelerationState('xm-account:1')).rejects.toThrow(/^本机加速进程启动失败。$/)
    await host.dispose()
    expect(mocks.fork).toHaveBeenCalledOnce()
    const unused = createAccelerationDevelopmentHost({ config, dataDirectory })
    await unused.dispose()
    expect(mocks.fork).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports the reason and the underlying error of a launch that never produced a worker', async () => {
    // 直到 2026-09-22 这条 catch 把 errno 和原文一起吞掉：一台永远起不来的机器
    // 在日志里只留下「本机加速进程启动失败。」，原因得靠反编译压缩产物去数字节。
    const failures: Array<{ reason: string; message: string }> = []
    mocks.fork.mockReturnValue(new FakeWorker())
    const host = createAccelerationDevelopmentHost({
      config, dataDirectory,
      onHelperFailure: (reason, error) => failures.push({ reason, message: error instanceof Error ? error.message : '' }),
    })
    mocks.fork.mockImplementationOnce(() => { throw Object.assign(new Error('EACCES: permission denied, spawn'), { code: 'EACCES' }) })
    const rejection: unknown = await host.getAccelerationState('xm-account:1').catch((error: unknown) => error)
    expect(failures).toEqual([{ reason: 'helper-launch', message: 'EACCES: permission denied, spawn' }])
    // 上屏的那句话仍旧不带原文；带出去的只有封闭集合里的那个名字。
    expect((rejection as Error).message).toBe('本机加速进程启动失败。')
    expect((rejection as { accelerationReason?: string }).accelerationReason).toBe('helper-launch')
    await host.dispose()
  })

  it('tells a helper working directory that could not be prepared apart from a launch that failed', async () => {
    // 同一个 catch 以前接住这两步，日志里于是分不出是哪一步——而这两步的下一步
    // 完全不同：一个去看临时文件夹，一个去看安全软件。
    const failures: string[] = []
    mocks.spawn.mockReturnValue(new FakeWorker())
    mocks.profile.mockImplementationOnce(() => { throw new Error('加速辅助进程数据目录无效。') })
    const host = createAccelerationDevelopmentHost({
      config: { ...config, profileSha256: config.coreSha256 }, dataDirectory, packaged: true,
      onHelperFailure: (reason) => failures.push(reason),
    })
    const rejection: unknown = await host.getAccelerationState('xm-account:1').catch((error: unknown) => error)
    expect(failures).toEqual(['helper-temp'])
    expect((rejection as { accelerationReason?: string }).accelerationReason).toBe('helper-temp')
    expect(mocks.spawn).not.toHaveBeenCalled()
    await host.dispose()
  })

  it('lets an isolated worker finish cleanup after its Windows parent exits abruptly', async () => {
    vi.useRealTimers()
    const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    const { worker, host } = setup()
    const request = host.getAccelerationState('xm-account:1')
    await flush()
    worker.respond(2, true, {})
    await request
    const configuredOptions = mocks.fork.mock.calls[0][2] as { detached?: boolean }
    await host.dispose()
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-worker-crash-test-'))
    const workerPath = path.join(directory, 'worker.cjs')
    const parentPath = path.join(directory, 'parent.cjs')
    const reportPath = path.join(directory, 'events.log')
    try {
      // These fixtures use only marker files and timers: no Mihomo, OS proxy,
      // real backend, account or network access is involved.
      await fs.writeFile(workerPath, `
const fs = require('node:fs')
const report = process.argv[2]
const write = value => fs.appendFileSync(report, value + '\\n')
const keepalive = setInterval(() => {}, 100)
setTimeout(() => process.exit(2), 20000).unref()
process.on('disconnect', () => {
  write('disconnected')
  setTimeout(() => { write('restored'); clearInterval(keepalive); process.exit(0) }, 100)
})
process.send('ready')
`, 'utf8')
      await fs.writeFile(parentPath, `
const { fork } = require('node:child_process')
const worker = fork(process.argv[2], [process.argv[3]], {
  detached: ${configuredOptions.detached === true}, windowsHide: true,
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
})
worker.on('message', () => process.exit(0))
`, 'utf8')
      // Two cold Node starts and a file write each, on whatever else the machine
      // is running: none of it gets a deadline of its own. The parent's exit and
      // the worker's report are waited for as events, so the test's own timeout
      // is the one bound and a hang still fails there. The worker's exit guard
      // above outlasts that timeout on purpose; it only keeps a stuck worker
      // from lingering after the run, and can never decide the outcome.
      const parent = spawn(process.execPath, [parentPath, workerPath, reportPath], { windowsHide: true, stdio: 'ignore' })
      try {
        const parentExit = await new Promise<number | null>((resolve, reject) => {
          parent.once('error', reject)
          parent.once('exit', (code) => resolve(code))
        })
        expect(parentExit).toBe(0)
      } finally { if (parent.exitCode === null && parent.signalCode === null) parent.kill() }
      let events = ''
      while (!events.includes('restored')) {
        await delay(25)
        events = await fs.readFile(reportPath, 'utf8').catch(() => '')
      }
      expect(events).toBe('disconnected\nrestored\n')
    } finally {
      expect(path.dirname(directory)).toBe(path.resolve(os.tmpdir()))
      expect(path.basename(directory)).toMatch(/^xm-worker-crash-test-/)
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 10_000)

  describe('idle exit', () => {
    function idleSetup(first = new FakeWorker(), second = new FakeWorker()) {
      mocks.fork.mockReturnValueOnce(first).mockReturnValueOnce(second)
      const host = createAccelerationDevelopmentHost({ config, dataDirectory, idleExitMs: 1_000 })
      return { host, first, second }
    }
    async function readState(host: ReturnType<typeof createAccelerationDevelopmentHost>, worker: FakeWorker) {
      const request = host.getAccelerationState('xm-account:1')
      await flush()
      worker.respond(Number(worker.sent.at(-1)!.id), true, { phase: 'idle' })
      return request
    }

    it('lets a helper that is not accelerating leave, then launches a fresh one on the next use', async () => {
      const { host, first, second } = idleSetup()
      await readState(host, first)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(first.sent.at(-1)).toMatchObject({ operation: 'idle' })
      first.respond(Number(first.sent.at(-1)!.id), true, true)
      await flush()
      // Leaving is the same IPC disconnect as quitting: the helper restores and
      // stops everything itself, and it is never mistaken for a crash.
      expect(first.disconnect).toHaveBeenCalledOnce()
      const next = host.getAccelerationState('xm-account:1')
      await flush()
      expect(mocks.fork).toHaveBeenCalledOnce()
      first.emit('exit', 0)
      first.emit('close', 0)
      await flush()
      expect(mocks.fork).toHaveBeenCalledTimes(2)
      await flush()
      second.respond(Number(second.sent.at(-1)!.id), true, { phase: 'idle' })
      expect(await next).toEqual({ phase: 'idle' })
      await host.dispose()
    })

    it('keeps a helper that says it is still busy and asks again later', async () => {
      const { host, first } = idleSetup()
      await readState(host, first)
      await vi.advanceTimersByTimeAsync(1_000)
      first.respond(Number(first.sent.at(-1)!.id), true, false)
      await flush()
      expect(first.disconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(first.sent.filter((message) => message.operation === 'idle')).toHaveLength(2)
      await host.dispose()
    })

    it('keeps the helper when a request arrives while it is being asked', async () => {
      const { host, first } = idleSetup()
      await readState(host, first)
      await vi.advanceTimersByTimeAsync(1_000)
      const idleId = Number(first.sent.at(-1)!.id)
      const start = host.startAcceleration('xm-account:1', 'system-proxy')
      await flush()
      first.respond(idleId, true, true)
      await flush()
      expect(first.disconnect).not.toHaveBeenCalled()
      first.respond(Number(first.sent.at(-1)!.id), true, { phase: 'active' })
      await start
      await host.dispose()
    })

    it('waits for the next quiet period after every use', async () => {
      const { host, first } = idleSetup()
      await readState(host, first)
      await vi.advanceTimersByTimeAsync(900)
      await readState(host, first)
      await vi.advanceTimersByTimeAsync(900)
      expect(first.sent.some((message) => message.operation === 'idle')).toBe(false)
      await vi.advanceTimersByTimeAsync(100)
      expect(first.sent.at(-1)).toMatchObject({ operation: 'idle' })
      await host.dispose()
    })

    it('never asks without the option, and stops asking once disposed', async () => {
      const worker = new FakeWorker()
      mocks.fork.mockReturnValue(worker)
      const host = createAccelerationDevelopmentHost({ config, dataDirectory })
      await readState(host, worker)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(worker.sent.some((message) => message.operation === 'idle')).toBe(false)
      await host.dispose()
      const idle = idleSetup()
      await readState(idle.host, idle.first)
      await idle.host.dispose()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(idle.first.sent.some((message) => message.operation === 'idle')).toBe(false)
    })
  })
})
