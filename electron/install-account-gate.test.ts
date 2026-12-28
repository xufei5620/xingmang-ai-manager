import { describe, expect, it, vi } from 'vitest'
import { installAccountGateErrorName, installAccountGateIn, installAccountGateMessages } from './install-account-gate-copy'
import {
  createInstallAccountCheck,
  InstallAccountGateError,
  installAccountVerdictNeedsSubscription,
  resolveInstallAccountVerdict,
  type InstallAccountCheckDependencies,
} from './install-account-gate'
import type { NewApiSubscription } from './new-api-client'

const now = Date.parse('2026-12-13T12:00:00Z')

function activeSubscription(overrides: Partial<NewApiSubscription> = {}): NewApiSubscription {
  return {
    id: 1, planId: 3, status: 'active', source: 'order',
    startedAt: '2026-12-01T00:00:00Z', endsAt: '2027-01-01T00:00:00Z',
    amountTotal: 500_000, amountUsed: 0, nextResetAt: null,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function dependencies(overrides: Partial<InstallAccountCheckDependencies> = {}): InstallAccountCheckDependencies {
  return {
    accountScope: () => 'solov:7',
    supportsSubscriptions: () => true,
    readBalance: vi.fn(async () => ({ quota: 500_000, quotaPerUnit: 500_000 })),
    readSubscription: vi.fn(async () => ({ billingPreference: null, activeSubscriptions: [] })),
    now: () => now,
    ...overrides,
  }
}

describe('resolveInstallAccountVerdict', () => {
  const balance = (quota: number) => ({ quota, quotaPerUnit: 500_000 })

  it('asks a signed-out customer to sign in first', () => {
    expect(resolveInstallAccountVerdict({ signedIn: false, balance: balance(500_000), supportsSubscriptions: true, now })).toBe('login-required')
  })

  it('lets a positive wallet through without reading the subscription', () => {
    const input = { signedIn: true, balance: balance(1), supportsSubscriptions: true, now }
    expect(installAccountVerdictNeedsSubscription(input)).toBe(false)
    expect(resolveInstallAccountVerdict(input)).toBe('allowed')
  })

  it('treats an empty wallet with a usable subscription as having balance, the same way the home page does', () => {
    const input = { signedIn: true, balance: balance(0), supportsSubscriptions: true, now }
    expect(installAccountVerdictNeedsSubscription(input)).toBe(true)
    expect(resolveInstallAccountVerdict({ ...input, subscription: { billingPreference: null, activeSubscriptions: [activeSubscription()] } })).toBe('allowed')
    expect(resolveInstallAccountVerdict({ ...input, subscription: { billingPreference: 'wallet_only', activeSubscriptions: [activeSubscription()] } })).toBe('balance-empty')
    expect(resolveInstallAccountVerdict({ ...input, subscription: { billingPreference: null, activeSubscriptions: [activeSubscription({ endsAt: '2026-12-01T00:00:00Z' })] } })).toBe('balance-empty')
    expect(resolveInstallAccountVerdict({ ...input, subscription: { billingPreference: null, activeSubscriptions: [] } })).toBe('balance-empty')
  })

  it('calls an empty wallet empty on a site without subscriptions', () => {
    expect(resolveInstallAccountVerdict({ signedIn: true, balance: balance(0), supportsSubscriptions: false, now })).toBe('balance-empty')
    expect(resolveInstallAccountVerdict({ signedIn: true, balance: balance(-5), supportsSubscriptions: false, now })).toBe('balance-empty')
  })

  it('does not decide when the balance or the subscription could not be read', () => {
    expect(resolveInstallAccountVerdict({ signedIn: true, balance: null, supportsSubscriptions: true, now })).toBe('unknown')
    expect(resolveInstallAccountVerdict({ signedIn: true, balance: { quota: 0, quotaPerUnit: 0 }, supportsSubscriptions: false, now })).toBe('unknown')
    expect(resolveInstallAccountVerdict({ signedIn: true, balance: { quota: Number.NaN, quotaPerUnit: 500_000 }, supportsSubscriptions: false, now })).toBe('unknown')
    expect(resolveInstallAccountVerdict({ signedIn: true, balance: balance(0), supportsSubscriptions: true, subscription: null, now })).toBe('unknown')
  })
})

describe('installAccountGateIn', () => {
  it('recognises the two refusals however Electron wraps them across IPC', () => {
    expect(installAccountGateIn(`Error invoking remote method 'cli:install': ${installAccountGateErrorName}: ${installAccountGateMessages.login}`)).toBe('login')
    expect(installAccountGateIn(installAccountGateMessages.recharge)).toBe('recharge')
    expect(installAccountGateIn('当前账号余额不足')).toBeNull()
  })

  it('names the error so its sentence survives the trip to the renderer', () => {
    const error = new InstallAccountGateError('recharge')
    expect(error.name).toBe(installAccountGateErrorName)
    expect(String(error)).toBe(`${installAccountGateErrorName}: 当前账号余额为 $0，充值后即可安装。`)
    expect(new InstallAccountGateError('login').message).toBe('请先登录账号，登录后即可安装。')
  })
})

describe('createInstallAccountCheck', () => {
  it('refuses a signed-out install and an empty account with the matching sentence', async () => {
    const signedOut = createInstallAccountCheck(dependencies({ accountScope: () => null }))
    await expect(signedOut.assertCanInstall()).rejects.toThrow(installAccountGateMessages.login)
    expect(await signedOut.allowsBucketObjects()).toBe(false)

    const empty = createInstallAccountCheck(dependencies({ readBalance: async () => ({ quota: 0, quotaPerUnit: 500_000 }) }))
    await expect(empty.assertCanInstall()).rejects.toMatchObject({ name: installAccountGateErrorName, gate: 'recharge' })
    expect(await empty.allowsBucketObjects()).toBe(false)
  })

  it('lets the install through but keeps the bucket closed when the balance cannot be read', async () => {
    const check = createInstallAccountCheck(dependencies({ readBalance: async () => { throw new Error('网络连接失败') } }))
    expect(await check.verdict()).toBe('unknown')
    await expect(check.assertCanInstall()).resolves.toBeUndefined()
    expect(await check.allowsBucketObjects()).toBe(false)
  })

  it('gives up on a balance read that never answers', async () => {
    vi.useFakeTimers()
    try {
      const check = createInstallAccountCheck(dependencies({ readBalance: () => new Promise(() => undefined), readTimeoutMs: 1_000 }))
      const verdict = check.verdict()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await verdict).toBe('unknown')
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats a login kept on this computer but not yet reconnected as unknown rather than signed out', async () => {
    let pending = true
    const check = createInstallAccountCheck(dependencies({ accountScope: () => null, sessionPending: () => pending }))
    expect(await check.verdict()).toBe('unknown')
    await expect(check.assertCanInstall()).resolves.toBeUndefined()
    pending = false
    expect(await check.verdict()).toBe('login-required')
  })

  it('waits for the startup session restore before deciding', async () => {
    const restore = deferred<void>()
    let scope: string | null = null
    const check = createInstallAccountCheck(dependencies({ accountScope: () => scope, sessionSettled: () => restore.promise }))
    const verdict = check.verdict()
    scope = 'solov:7'
    restore.resolve()
    expect(await verdict).toBe('allowed')
  })

  it('does not wait forever for a startup restore that hangs', async () => {
    vi.useFakeTimers()
    try {
      const check = createInstallAccountCheck(dependencies({ accountScope: () => null, sessionSettled: () => new Promise(() => undefined), sessionWaitMs: 2_000 }))
      const verdict = check.verdict()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await verdict).toBe('login-required')
    } finally {
      vi.useRealTimers()
    }
  })

  it('remembers a confirmed balance for a while and shares one read between concurrent questions', async () => {
    let clock = now
    const readBalance = vi.fn(async () => ({ quota: 1, quotaPerUnit: 500_000 }))
    const check = createInstallAccountCheck(dependencies({ readBalance, now: () => clock, allowedTtlMs: 60_000 }))
    expect(await Promise.all([check.allowsBucketObjects(), check.allowsBucketObjects(), check.verdict()])).toEqual([true, true, 'allowed'])
    expect(readBalance).toHaveBeenCalledTimes(1)
    clock += 59_000
    expect(await check.allowsBucketObjects()).toBe(true)
    expect(readBalance).toHaveBeenCalledTimes(1)
    clock += 2_000
    expect(await check.allowsBucketObjects()).toBe(true)
    expect(readBalance).toHaveBeenCalledTimes(2)
  })

  it('reads again after an empty answer so a fresh top-up counts at once', async () => {
    let quota = 0
    const readBalance = vi.fn(async () => ({ quota, quotaPerUnit: 500_000 }))
    const check = createInstallAccountCheck(dependencies({ readBalance, supportsSubscriptions: () => false }))
    await expect(check.assertCanInstall()).rejects.toThrow(installAccountGateMessages.recharge)
    quota = 500_000
    await expect(check.assertCanInstall()).resolves.toBeUndefined()
    expect(readBalance).toHaveBeenCalledTimes(2)
  })

  it('does not start a cancelled check after the startup session settles', async () => {
    const restore = deferred<void>()
    const deps = dependencies({ sessionSettled: () => restore.promise })
    const check = createInstallAccountCheck(deps)
    const controller = new AbortController()
    const first = check.assertCanInstall(controller.signal)
    controller.abort()
    restore.resolve()
    await expect(first).rejects.toBe(controller.signal.reason)
    expect(deps.readBalance).not.toHaveBeenCalled()
    await check.assertCanInstall()
    expect(deps.readBalance).toHaveBeenCalledTimes(1)
  })

  it('keeps a fresh approval cached when a detached balance check finishes last', async () => {
    const old = deferred<{ quota: number; quotaPerUnit: number }>()
    const readBalance = vi.fn(async () => ({ quota: 1, quotaPerUnit: 500_000 })).mockReturnValueOnce(old.promise)
    const check = createInstallAccountCheck(dependencies({ readBalance }))
    const controller = new AbortController()
    const first = check.assertCanInstall(controller.signal)
    controller.abort()
    const retry = check.assertCanInstall()
    await new Promise<void>((resolve) => setImmediate(resolve))
    old.resolve({ quota: 0, quotaPerUnit: 500_000 })
    const [cancelled, installed] = await Promise.allSettled([first, retry])
    expect(cancelled).toEqual({ status: 'rejected', reason: controller.signal.reason })
    expect(installed.status).toBe('fulfilled')
    expect(await check.allowsBucketObjects()).toBe(true)
    expect(readBalance).toHaveBeenCalledTimes(2)
  })

  it('does not let a second cancellation of an older shared read detach the next read', async () => {
    const old = deferred<{ quota: number; quotaPerUnit: number }>()
    const fresh = deferred<{ quota: number; quotaPerUnit: number }>()
    const readBalance = vi.fn(() => fresh.promise).mockReturnValueOnce(old.promise)
    const check = createInstallAccountCheck(dependencies({ readBalance }))
    const a = new AbortController()
    const b = new AbortController()
    const cancelled = Promise.allSettled([check.assertCanInstall(a.signal), check.assertCanInstall(b.signal)])
    a.abort()
    const retry = check.assertCanInstall()
    b.abort()
    const download = check.allowsBucketObjects()
    old.resolve({ quota: 1, quotaPerUnit: 500_000 })
    fresh.resolve({ quota: 1, quotaPerUnit: 500_000 })
    await retry
    expect(await download).toBe(true)
    expect(readBalance).toHaveBeenCalledTimes(2)
    expect(await cancelled).toEqual([
      { status: 'rejected', reason: a.signal.reason },
      { status: 'rejected', reason: b.signal.reason },
    ])
  })

  it('does not carry one account\'s balance over to the next', async () => {
    let scope = 'solov:7'
    const readBalance = vi.fn(async () => ({ quota: scope === 'solov:7' ? 1 : 0, quotaPerUnit: 500_000 }))
    const check = createInstallAccountCheck(dependencies({ accountScope: () => scope, readBalance, supportsSubscriptions: () => false }))
    expect(await check.verdict()).toBe('allowed')
    scope = 'solov-api:9'
    expect(await check.verdict()).toBe('balance-empty')
  })

  it('discards an answer that arrives after the account changed', async () => {
    const balance = deferred<{ quota: number; quotaPerUnit: number }>()
    let scope = 'solov:7'
    const check = createInstallAccountCheck(dependencies({ accountScope: () => scope, readBalance: () => balance.promise }))
    const verdict = check.verdict()
    await Promise.resolve()
    scope = 'solov:8'
    balance.resolve({ quota: 1, quotaPerUnit: 500_000 })
    expect(await verdict).toBe('unknown')
  })

  it('reads the subscription only when the wallet is empty', async () => {
    const readSubscription = vi.fn(async () => ({ billingPreference: null, activeSubscriptions: [activeSubscription()] }))
    const funded = createInstallAccountCheck(dependencies({ readSubscription }))
    expect(await funded.verdict()).toBe('allowed')
    expect(readSubscription).not.toHaveBeenCalled()

    const subscribed = createInstallAccountCheck(dependencies({ readBalance: async () => ({ quota: 0, quotaPerUnit: 500_000 }), readSubscription }))
    expect(await subscribed.verdict()).toBe('allowed')
    expect(readSubscription).toHaveBeenCalledTimes(1)

    const unreadable = createInstallAccountCheck(dependencies({ readBalance: async () => ({ quota: 0, quotaPerUnit: 500_000 }), readSubscription: async () => { throw new Error('服务暂时不可用') } }))
    expect(await unreadable.verdict()).toBe('unknown')
  })
})
