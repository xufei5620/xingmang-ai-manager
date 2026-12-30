import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAiChatService, type AiChatStreamEvent } from './ai-chat-service'
import { AppSettingsStore } from './app-settings'
import { inspectProviderConfig as realInspectProviderConfig } from './config-files'
import type { DownloadAccelerationLease } from './download-acceleration'
import { safeAccountError } from './native-chat/service-runtime-errors'
import { mapErrorToNativeChatError } from './native-chat/types'
import { relayQuotaFailureMessages } from './relay-quota-failure'
import { createServiceContext } from './system-service-context'
import type { SystemServiceOptions } from './system-service'

// #1070 第 2 步把 createSystemService 开头那段搬成了 createServiceContext。这里钉住各簇都会拿去用、
// 搬家时最容易悄悄变样的几条：缺省往严里取、管理员身份查 npm 元数据不换 fetch、下载加速的计数和归还、
// 日志里的失败原因不带用户目录、Windows 最新 PATH 的读取和交出、读不出的配置算动过、保存配置的排队，
// 以及几簇共用的那份型号列表缓存。

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createContext(options: SystemServiceOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-service-context-'))
  temporaryDirectories.push(root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  return createServiceContext(store, {
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    ...options,
  })
}

function lease(accelerated: boolean) {
  const release = vi.fn(async () => undefined)
  const value: DownloadAccelerationLease = { endpoint: null, accelerated, release }
  return { value, release }
}

describe('system service context', () => {
  it.each([
    ['solov-api', { code: 'API_KEY_QUOTA_EXHAUSTED' }, 'CHAT_ALLOWANCE_LIMIT', '额度上限已用完'],
    ['solov', { code: 'pre_consume_token_quota_failed' }, 'CHAT_ALLOWANCE_LIMIT', '剩余额度不足'],
    ['solov-api', { type: 'billing_error', message: 'api key 5小时限额已用完' }, 'CHAT_ALLOWANCE_LIMIT', '5小时限额已用完'],
    ['solov-api', { type: 'billing_error', message: 'daily usage limit exceeded' }, 'SUBSCRIPTION_LIMIT', '每日限额已用完'],
    ['solov', { code: 'subscription_quota_exhausted' }, 'SUBSCRIPTION_LIMIT', '订阅额度已用完'],
  ] as const)('preserves a structured %s limit through the model probe: %j', async (site, rejection, code, reason) => {
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ error: { message: 'private', ...rejection } }, { status: 403 }))
    const context = createContext({ getRelaySiteId: () => site, relayFetch })
    const failure = await context.fetchAvailableModels('fixture-only').then(() => null, (error: unknown) => error)
    const result = mapErrorToNativeChatError(safeAccountError(failure, { siteId: site === 'solov' ? 'xm' : 'api' }))
    expect(result.code).toBe(code)
    expect(result.customerMessage).toContain(reason)
    expect(result.customerMessage).not.toMatch(/private|fixture-only|充值/)
    expect(mapErrorToNativeChatError(result)).toEqual(result)
  })

  it.each([
    ['solov', { error: { code: 'insufficient_user_quota', message: '用户额度不足' } }, true],
    ['solov-api', { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }, true],
    ['solov-api', { error: { type: 'billing_error', message: 'insufficient balance' } }, true],
    ['solov', { error: { message: '用户额度不足' } }, false],
    ['solov', { type: 'upstream_error', error: { code: 'insufficient_user_quota', message: '用户额度不足' } }, false],
    ['solov-api', { error: { code: 'insufficient_user_quota', message: '用户额度不足' } }, false],
  ] as const)('keeps only the verified %s model probe decision for both chat paths: %j', async (site, payload, confirmed) => {
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ ...payload, extra: 'private' }, { status: 403 }))
    const context = createContext({ getRelaySiteId: () => site, relayFetch })
    const failure = await context.fetchAvailableModels('fixture-only', { routed: true }).then(() => null, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).toContain('模型查询失败，服务返回 403')
    expect(JSON.stringify(failure)).not.toMatch(/private|fixture-only|用户额度不足|INSUFFICIENT_BALANCE/)
    expect(relayFetch).toHaveBeenCalledTimes(1)
    const siteId = site === 'solov' ? 'xm' : 'api'
    const message = confirmed ? relayQuotaFailureMessages.balance : '这个模型暂时用不了，换一个模型试试'
    const native = mapErrorToNativeChatError(safeAccountError(failure, { siteId }))
    expect(native).toMatchObject({ code: confirmed ? 'INSUFFICIENT_BALANCE' : 'MODEL_TEMPORARILY_UNAVAILABLE', customerMessage: message })
    for (const other of [{ siteId, hasBalance: true }, { siteId: siteId === 'xm' ? 'api' : 'xm' }] as const) {
      expect(safeAccountError(failure, other).code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    }
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<typeof fetch>()
    const service = createAiChatService({
      credentialCoordinator: { async resolveCredential() { throw failure } }, fetchImpl,
      backend: site === 'solov' ? 'new-api' : 'sub2api', emit: (_sender, event) => events.push(event),
    })
    const input = { group: 'test', model: 'gpt-5.4', messages: [{ role: 'user' as const, content: 'hi' }] }
    service.start({ ...input, senderId: 1, requestId: 'before-send' })
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'upstream-http-error', message })])
    await expect(service.completeOnce(input)).rejects.toMatchObject({ answered: false, quota: confirmed ? 'balance' : 'unavailable', message })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('fails closed when the host does not say how commands may run', () => {
    const context = createContext()

    expect(context.windowsExecutionMode).toBe('trusted-only')
    expect(context.platform).toBe(process.platform)
    expect(context.codexEnv.CODEX_HOME).toBe(context.providerRoots.codexHome)
  })

  it('keeps the elevated npm metadata lookup on the bundled certificate store', async () => {
    const globalFetch = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', globalFetch)
    const registryFetch = vi.fn(async () => new Response('{}'))

    const elevated = createContext({ platform: 'win32', windowsExecutionMode: 'trusted-only', registryFetch })
    await elevated.registryMetadataFetch('https://registry.npmjs.org/x')
    expect(registryFetch).not.toHaveBeenCalled()
    expect(globalFetch).toHaveBeenCalledTimes(1)

    const sameUser = createContext({ platform: 'win32', windowsExecutionMode: 'same-user', registryFetch })
    await sameUser.registryMetadataFetch('https://registry.npmjs.org/x')
    expect(registryFetch).toHaveBeenCalledTimes(1)
    expect(globalFetch).toHaveBeenCalledTimes(1)
  })

  it('counts an accelerated download only while it runs and always hands the lease back', async () => {
    const accelerated = lease(true)
    const context = createContext({ acquireDownloadAcceleration: async () => accelerated.value })
    const notes: string[] = []

    const seen = await context.withDownloadAcceleration((message) => notes.push(message), async () => context.acceleratedDownloadCount())
    expect(seen).toBe(1)
    expect(context.acceleratedDownloadCount()).toBe(0)
    expect(accelerated.release).toHaveBeenCalledTimes(1)
    expect(notes).toEqual(['正在准备下载加速', '已为本次下载启用加速线路（未改动系统代理）'])

    await expect(context.withDownloadAcceleration(null, async () => {
      throw new Error('下载失败')
    })).rejects.toThrow('下载失败')
    expect(context.acceleratedDownloadCount()).toBe(0)
    expect(accelerated.release).toHaveBeenCalledTimes(2)
  })

  it('still downloads when no accelerated line can be had', async () => {
    const direct = lease(false)
    const acquireFailing = vi.fn(async (): Promise<DownloadAccelerationLease> => {
      throw new Error('加速没起来')
    })
    const unavailable = createContext({ acquireDownloadAcceleration: acquireFailing })
    await expect(unavailable.withDownloadAcceleration(null, async () => 'done')).resolves.toBe('done')
    expect(acquireFailing).toHaveBeenCalledTimes(1)

    const notAccelerated = createContext({ acquireDownloadAcceleration: async () => direct.value })
    const seen = await notAccelerated.withDownloadAcceleration(null, async () => notAccelerated.acceleratedDownloadCount())
    expect(seen).toBe(0)
    expect(direct.release).toHaveBeenCalledTimes(1)
  })

  it('adds the file-in-use sentence only when the failure really is a locked file', async () => {
    const logged: string[] = []
    const context = createContext({ runtimeLog: { log: (_level, _source, event) => { logged.push(event) } } })

    await expect(context.describeOccupiedCliFailure('claude', new Error('下载失败'), '下载失败', null, '更新')).resolves.toBeNull()
    expect(logged).toEqual([])
  })

  // #1407 P3-3：只有 Windows 锁着正开着的程序文件，遥控也只开 Codex。
  it('asks the remote control to let go of Codex only before a Codex change on Windows', async () => {
    const releaseCodexRemote = vi.fn(async () => undefined)
    const windows = createContext({ platform: 'win32', releaseCodexRemote })

    await windows.releaseRemoteCodex('codex', 'update')
    await windows.releaseRemoteCodex('codex', 'uninstall')
    await windows.releaseRemoteCodex('claude', 'update')
    expect(releaseCodexRemote.mock.calls).toEqual([['update'], ['uninstall']])

    for (const platform of ['darwin', 'linux'] as const) {
      await createContext({ platform, releaseCodexRemote }).releaseRemoteCodex('codex', 'update')
    }
    expect(releaseCodexRemote).toHaveBeenCalledTimes(2)
    await expect(createContext({ platform: 'win32' }).releaseRemoteCodex('codex', 'update')).resolves.toBeUndefined()
  })

  it('keeps the user home out of a logged failure reason', () => {
    const context = createContext()
    const home = context.providerRoots.userHome

    const reason = context.credentialFailureReason(new Error(`EACCES: ${path.join(home, '.claude', 'settings.json')}`))

    expect(reason).not.toContain(home)
    expect(reason).toContain('settings.json')
    expect(context.credentialFailureReason('plain text')).toBe('plain text')
  })

  it('hands out the newest Windows PATH it read and reads it at most once every few seconds', async () => {
    const readWindowsLivePath = vi.fn(async () => 'C:\\Program Files\\PowerShell\\7')
    const context = createContext({
      platform: 'win32',
      readWindowsLivePath,
      resolveWindowsMachinePaths: () => ({
        systemRoot: 'C:\\Windows',
        system32: 'C:\\Windows\\System32',
        programFiles: 'C:\\Program Files',
        programFilesX86: null,
        programData: 'C:\\ProgramData',
      }),
    })
    expect(context.currentWindowsLivePath()).toBeNull()

    await Promise.all([context.refreshWindowsLivePath(), context.refreshWindowsLivePath()])
    await context.refreshWindowsLivePath()

    expect(context.currentWindowsLivePath()).toBe('C:\\Program Files\\PowerShell\\7')
    expect(readWindowsLivePath).toHaveBeenCalledTimes(1)
    expect(readWindowsLivePath).toHaveBeenCalledWith('C:\\Windows\\System32', process.env)
  })

  it('never reads the Windows PATH on other systems', async () => {
    const readWindowsLivePath = vi.fn(async () => 'C:\\x')
    const context = createContext({ platform: 'darwin', readWindowsLivePath })

    await context.refreshWindowsLivePath()

    expect(readWindowsLivePath).not.toHaveBeenCalled()
    expect(context.currentWindowsLivePath()).toBeNull()
  })

  it('counts a config it can no longer read as touched', () => {
    let fail = false
    const inspectProviderConfig = vi.fn((...args: Parameters<NonNullable<SystemServiceOptions['inspectProviderConfig']>>) => {
      if (fail) throw new Error('reparse point in the way')
      return realInspectProviderConfig(...args)
    })
    const context = createContext({ inspectProviderConfig })
    const before = context.inspectNativeProviderConfig('codex')

    expect(context.untouchedSince('codex', before)).toBe(true)
    fail = true
    expect(context.untouchedSince('codex', before)).toBe(false)
  })

  it('runs queued config writes one after another even after one fails', async () => {
    const context = createContext()
    const order: string[] = []
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve })

    const first = context.serializeConfigWrite(async () => {
      order.push('first:start')
      await firstHeld
      order.push('first:end')
      throw new Error('写失败')
    })
    const second = context.serializeConfigWrite(async () => {
      order.push('second')
      return 'saved'
    })
    await Promise.resolve()
    expect(order).toEqual(['first:start'])
    releaseFirst()

    await expect(first).rejects.toThrow('写失败')
    await expect(second).resolves.toBe('saved')
    expect(order).toEqual(['first:start', 'first:end', 'second'])
  })

  it('asks the relay for the model list once per key and asks again when told to bypass the cache', async () => {
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'fixture-model' }] }))
    const context = createContext({ relayFetch })

    await expect(context.fetchAvailableModels('sk-fixture')).resolves.toEqual(['fixture-model'])
    await expect(context.fetchAvailableModels(' sk-fixture ')).resolves.toEqual(['fixture-model'])
    expect(relayFetch).toHaveBeenCalledTimes(1)

    await context.fetchAvailableModels('sk-fixture', { bypassCache: true })
    expect(relayFetch).toHaveBeenCalledTimes(2)
    await expect(context.fetchAvailableModels('sk-bad\u0000')).rejects.toThrow('密钥格式不对，请重新复制完整的密钥')
    expect(relayFetch).toHaveBeenCalledTimes(2)
  })
})
