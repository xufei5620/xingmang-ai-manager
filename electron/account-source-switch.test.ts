import { describe, expect, it, vi } from 'vitest'
import type { ProviderId } from './catalog'
import type { ConnectionCheckLayer, ConnectionCheckResult } from './connection-check'
import { AccountSourceRollbackError, AccountSourceServiceUnavailableError, accountSourcePreferredModel, shouldRollBackAfterCheck, switchAccountSource, type AccountSourceSwitchDependencies } from './account-source-switch'
import { networkFailureMessages } from './network-failure'
import type { RunningToolsReport } from './running-tools'

function check(
  ok: boolean,
  layer: ConnectionCheckLayer,
  summary = '密钥被拒绝（HTTP 401），可能已被吊销或属于其他账号',
  extras: { status?: number, detail?: string } = {},
): ConnectionCheckResult {
  return {
    provider: 'claude', siteId: 'solov', ok, layer, summary, nextStep: '请先重新登录，再在首页重新写入密钥',
    endpoint: null, model: null, detail: extras.detail ?? null, status: extras.status ?? (ok ? 200 : 401), durationMs: 1, checkedAt: '2026-09-22T00:00:00.000Z',
  }
}

function dependencies(overrides: Partial<AccountSourceSwitchDependencies> = {}) {
  const steps: string[] = []
  const deps: AccountSourceSwitchDependencies = {
    wasOfficial: () => true,
    createBackup: (provider: ProviderId) => { steps.push(`backup:${provider}`); return { id: 'backup-1' } },
    restoreBackup: (id: string) => { steps.push(`restore:${id}`) },
    writeAccountConfig: async () => { steps.push('write:account') },
    writeOfficialConfig: async () => { steps.push('write:official') },
    setOfficialPreference: async (_provider, official) => { steps.push(`preference:${official}`) },
    restoreOfficialCredentials: async () => { steps.push('credentials:restore') },
    checkConnection: async () => { steps.push('check'); return check(true, 'unknown', '连接正常') },
    officialLoginPresent: () => true,
    ...overrides,
  }
  return { deps, steps }
}

describe('switchAccountSource', () => {
  it('signals incomplete recovery to the agents page without logging a successful rollback', async () => {
    const log = vi.fn()
    const { deps } = dependencies({
      checkConnection: async () => check(false, 'credential'),
      restoreBackup: () => { throw new Error('文件被占用') },
      log,
    })
    await expect(switchAccountSource(deps, 'claude', 'account')).rejects.toBeInstanceOf(AccountSourceRollbackError)
    expect(log.mock.calls.map(([, event]) => event)).toEqual(['account-source.rollback-failed'])
  })

  it.each([
    ['account', 'readOnly', /改用当前账号未完成.*只读.*原配置未改动.*取消只读/],
    ['official', 'adminOwned', /切回官方账号未完成.*管理员所有.*原配置未改动.*写入权限/],
  ] as const)('stops before any write or restore when preflight blocks switching to %s', async (target, blocker, message) => {
    const configWriteBlocker = vi.fn(() => blocker)
    const { deps, steps } = dependencies({ configWriteBlocker })
    await expect(switchAccountSource(deps, 'codex', target)).rejects.toThrow(message)
    expect(configWriteBlocker).toHaveBeenCalledWith('codex', target)
    expect(steps).toEqual([])
  })

  it('reports an unsafe path detected before switching as untouched without running recovery', async () => {
    const { deps, steps } = dependencies({ configWriteBlocker: () => { throw new Error('配置路径无法验证') } })
    await expect(switchAccountSource(deps, 'claude', 'official')).rejects.toThrow(/切回官方账号未完成.*配置路径无法验证.*原配置未改动/)
    expect(steps).toEqual([])
  })

  it('restores all three parts if a write fails with the same wording as a preflight refusal', async () => {
    const { deps, steps } = dependencies({
      configWriteBlocker: () => null,
      writeAccountConfig: async () => { throw new Error('该文件已被设为只读，原配置未改动。') },
    })
    await expect(switchAccountSource(deps, 'claude', 'account')).rejects.toThrow('已恢复到切换前的配置')
    expect(steps).toEqual(['backup:claude', 'restore:backup-1', 'credentials:restore', 'preference:true'])
  })

  it.each(['restoreBackup', 'restoreOfficialCredentials', 'setOfficialPreference'] as const)(
    'never claims success for an empty rejection from %s and still attempts every restore', async (failedStep) => {
      const log = vi.fn()
      const { deps } = dependencies({ checkConnection: async () => check(false, 'model'), log })
      const restores = ['restoreBackup', 'restoreOfficialCredentials', 'setOfficialPreference'] as const
      for (const step of restores) {
        deps[step] = vi.fn(async () => { if (step === failedStep) throw '' })
      }
      await expect(switchAccountSource(deps, 'claude', 'account')).rejects.toThrow(/自动恢复也未完成（.+）.*恢复切换前的备份/)
      for (const step of restores) expect(deps[step]).toHaveBeenCalledOnce()
      expect(log.mock.calls.map(([, event]) => event)).toEqual(['account-source.rollback-failed'])
    },
  )

  it('logs rollback only after the last recovery step has completed', async () => {
    const events: string[] = []
    const { deps } = dependencies({
      checkConnection: async () => check(false, 'model'),
      setOfficialPreference: async () => { await Promise.resolve(); events.push('preference restored') },
      log: (_level, event) => { events.push(event) },
    })
    await expect(switchAccountSource(deps, 'claude', 'account')).rejects.toThrow('已恢复到切换前的配置')
    expect(events).toEqual(['preference restored', 'account-source.rolled-back'])
  })

  it('backs up before writing the account config and reports a verified switch', async () => {
    const { deps, steps } = dependencies()
    const result = await switchAccountSource(deps, 'claude', 'account')
    expect(steps).toEqual(['backup:claude', 'write:account', 'check'])
    expect(result).toMatchObject({ provider: 'claude', target: 'account', backupId: 'backup-1', verified: true, loginRequired: false })
    expect(result.message).toContain('已改用当前账号，连接自检通过')
    expect(result.message).toContain('需关闭后重新打开')
  })

  it('rolls everything back when the check says the written config cannot work', async () => {
    const { deps, steps } = dependencies({ checkConnection: async () => check(false, 'credential') })
    await expect(switchAccountSource(deps, 'claude', 'account')).rejects.toThrow(/未能连通：密钥被拒绝.*已恢复到切换前的配置/)
    expect(steps).toEqual(['backup:claude', 'write:account', 'restore:backup-1', 'credentials:restore', 'preference:true'])
  })

  it('restores the preference the tool had before, not a guessed one', async () => {
    const { deps, steps } = dependencies({ wasOfficial: () => false, writeAccountConfig: async () => { throw new Error('对应分组密钥未就绪') } })
    await expect(switchAccountSource(deps, 'codex', 'account')).rejects.toThrow('改用当前账号未完成：对应分组密钥未就绪。已恢复到切换前的配置。')
    expect(steps).toContain('preference:false')
  })

  it('does not stack a second full stop after a reason that already ends a sentence', async () => {
    const reason = 'config.toml 是一个链接。为保障安全，星芒不会写入链接，原有设置未改动。请将其替换为普通文件后重试。'
    const { deps } = dependencies({ writeAccountConfig: async () => { throw new Error(reason) } })
    await expect(switchAccountSource(deps, 'codex', 'account')).rejects.toThrow(`改用当前账号未完成：${reason}已恢复到切换前的配置。`)
    const official = dependencies({ writeOfficialConfig: async () => { throw new Error(reason) } })
    await expect(switchAccountSource(official.deps, 'codex', 'official')).rejects.toThrow(`切回官方账号未完成：${reason}已恢复到切换前的配置。`)
  })

  it.each(['network', 'unknown'] as const)('keeps the switch when the %s layer fails, but says it is unverified', async (layer) => {
    const { deps, steps } = dependencies({ checkConnection: async () => check(false, layer, '网络暂时连不上', { status: 500 }) })
    const result = await switchAccountSource(deps, 'codex', 'account')
    expect(steps).not.toContain('restore:backup-1')
    expect(result.verified).toBe(false)
    expect(result.message).toContain('本次未能确认可用：网络暂时连不上')
  })

  it('does not blame the key or roll back when the check says the service is unavailable', async () => {
    const { deps, steps } = dependencies({ checkConnection: async () => check(false, 'service', '服务暂时不可用（HTTP 522），可能正在维护或线路繁忙', { status: 522 }) })
    const result = await switchAccountSource(deps, 'claude', 'account')
    expect(steps).toEqual(['backup:claude', 'write:account'])
    expect(result.verified).toBe(false)
    expect(result.message).toContain('服务暂时不可用（维护或线路繁忙），您无需做任何改动，请稍后重试。')
    expect(result.message).not.toContain('密钥')
  })

  it('leaves the config alone when the service is unavailable while the key is being issued', async () => {
    const { deps, steps } = dependencies({ writeAccountConfig: async () => { throw new AccountSourceServiceUnavailableError() } })
    await expect(switchAccountSource(deps, 'codex', 'account')).rejects.toThrow(
      '改用当前账号未完成：服务暂时不可用（维护或线路繁忙），您无需做任何改动，请稍后重试。原配置未改动。',
    )
    expect(steps).toEqual(['backup:codex'])
  })

  it('still rolls back a 503 that says the group has no channel', async () => {
    const { deps, steps } = dependencies({ checkConnection: async () => check(false, 'group', '当前账号分组下没有可用渠道', { status: 503, detail: '当前分组 default 下对于模型 x 无可用渠道' }) })
    await expect(switchAccountSource(deps, 'claude', 'account')).rejects.toThrow('已恢复到切换前的配置')
    expect(steps).toContain('restore:backup-1')
  })

  it('keeps the switch and passes on the quota advice when the quota ran out', async () => {
    const { deps, steps } = dependencies({ checkConnection: async () => ({
      ...check(false, 'quota', 'Codex 的额度已用完（HTTP 401），这是为该工具设置的上限', { status: 401, detail: '该令牌额度已用尽' }),
      nextStep: '请在「个人中心 › 密钥管理」的「每个工具的额度上限」中调高该工具的额度，再重新自检',
    }) })
    const result = await switchAccountSource(deps, 'codex', 'account')
    expect(steps).not.toContain('restore:backup-1')
    expect(result.message).toContain('但Codex 的额度已用完（HTTP 401），这是为该工具设置的上限。请在「个人中心 › 密钥管理」的「每个工具的额度上限」中调高该工具的额度')
    expect(result.message).not.toContain('密钥被拒绝')
  })

  it('does not call a rate limit an exhausted quota', async () => {
    const { deps } = dependencies({ checkConnection: async () => check(false, 'quota', '请求过于频繁或已达用量上限（HTTP 429）', { status: 429 }) })
    const result = await switchAccountSource(deps, 'codex', 'account')
    expect(result.message).toContain('本次未能确认可用：请求过于频繁')
  })

  it('keeps the switch when the check itself could not run', async () => {
    const { deps } = dependencies({ checkConnection: async () => { throw new Error('boom') } })
    const result = await switchAccountSource(deps, 'gemini', 'account')
    expect(result.verified).toBe(false)
    expect(result.message).toContain('连接自检未完成')
  })

  it('does not touch any config when the backup fails', async () => {
    const write = vi.fn(async () => undefined)
    const { deps } = dependencies({ createBackup: () => { throw new Error('磁盘已满') }, writeAccountConfig: write, writeOfficialConfig: write })
    const attempt = switchAccountSource(deps, 'claude', 'official')
    await expect(attempt).rejects.toThrow('切换前的备份未完成，已取消切换，配置未改动：磁盘已满')
    await expect(attempt).rejects.not.toBeInstanceOf(AccountSourceRollbackError)
    expect(write).not.toHaveBeenCalled()
  })

  it('points the user at the backups page when the automatic rollback also fails', async () => {
    const { deps } = dependencies({
      checkConnection: async () => check(false, 'model'),
      restoreBackup: () => { throw new Error('文件被占用') },
    })
    await expect(switchAccountSource(deps, 'claude', 'account')).rejects.toThrow(/自动恢复也未完成（文件被占用），请在「设置 › 备份迁移」中恢复切换前的备份/)
  })

  it('switches back to the official account without sending any request', async () => {
    const { deps, steps } = dependencies()
    const result = await switchAccountSource(deps, 'codex', 'official')
    expect(steps).toEqual(['backup:codex', 'write:official'])
    expect(result).toMatchObject({ target: 'official', verified: false, loginRequired: false })
    expect(result.message).toContain('Codex（包括桌面端）需关闭后重新打开')
  })

  it('tells the user how to log in when no official login exists on this computer', async () => {
    const { deps } = dependencies({ officialLoginPresent: () => false })
    const result = await switchAccountSource(deps, 'claude', 'official')
    expect(result.loginRequired).toBe(true)
    expect(result.message).toContain('输入 /login')
  })

  it('does not claim a login is missing when it cannot tell', async () => {
    const { deps } = dependencies({ officialLoginPresent: () => null })
    expect((await switchAccountSource(deps, 'codex', 'official')).loginRequired).toBe(false)
  })

  it('restores the backup when switching back to official fails midway', async () => {
    const { deps, steps } = dependencies({ writeOfficialConfig: async () => { throw new Error('当前配置不是星芒中转') }, wasOfficial: () => false })
    await expect(switchAccountSource(deps, 'claude', 'official')).rejects.toThrow('切回官方账号未完成')
    expect(steps).toEqual(['backup:claude', 'restore:backup-1', 'preference:false'])
  })
})

describe('shouldRollBackAfterCheck', () => {
  it('rolls back only on layers that mean the written config is wrong', () => {
    const base = { status: 400 }
    for (const layer of ['unconfigured', 'config', 'credential', 'group', 'model', 'protocol'] as const) expect(shouldRollBackAfterCheck({ ...base, ok: false, layer })).toBe(true)
    for (const layer of ['network', 'service', 'quota', 'unknown'] as const) expect(shouldRollBackAfterCheck({ ...base, ok: false, layer })).toBe(false)
    expect(shouldRollBackAfterCheck({ ...base, ok: true, layer: 'credential' })).toBe(false)
  })
})

// 0.2.24 深查「反复切换」N5：改用当前账号时客户原来选的型号要带上，签发那边账号还列着就留着。
describe('accountSourcePreferredModel', () => {
  it('keeps the model of a config already on the account site and otherwise the one remembered before the official switch', () => {
    const remembered = vi.fn(() => 'gpt-5.6-sol')
    expect(accountSourcePreferredModel({ matchesRelay: true, model: ' gpt-5.4-mini ' }, remembered)).toBe('gpt-5.4-mini')
    expect(remembered).not.toHaveBeenCalled()
    // On the official account the config holds the official side's model, never the account's.
    expect(accountSourcePreferredModel({ matchesRelay: false, model: 'gpt-5.5' }, () => 'gpt-5.4-mini')).toBe('gpt-5.4-mini')
    expect(accountSourcePreferredModel({ matchesRelay: true, model: '' }, () => 'grok-code-fast')).toBe('grok-code-fast')
    expect(accountSourcePreferredModel({ matchesRelay: false, model: 'glm-5' }, () => null)).toBeUndefined()
    expect(accountSourcePreferredModel(undefined, () => undefined)).toBeUndefined()
  })
})

describe('switchAccountSource restart hint', () => {
  function running(overrides: Partial<RunningToolsReport> = {}): RunningToolsReport {
    return { running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: true, ...overrides }
  }

  it('drops the restart sentence when the tool is not open', async () => {
    const { deps } = dependencies({ inspectRunning: async () => running() })
    const result = await switchAccountSource(deps, 'claude', 'account')
    expect(result.message).toBe('已改用当前账号，连接自检通过。')
    expect(result.runningTools).toEqual(running())
  })

  it('keeps a single full stop after a campus network sign-in warning', async () => {
    const { deps, steps } = dependencies({
      checkConnection: async () => check(false, 'network', networkFailureMessages.intercepted, { status: 200 }),
      inspectRunning: async () => running(),
    })
    const result = await switchAccountSource(deps, 'claude', 'account')
    expect(steps).toEqual(['backup:claude', 'write:account'])
    expect(result.verified).toBe(false)
    expect(result.message).toBe(`已改用当前账号，本次未能确认可用：${networkFailureMessages.intercepted}`)
  })

  it('names the tool and Codex desktop only when they are actually open', async () => {
    const inspectRunning = vi.fn(async () => running({ running: ['codex'], codexDesktopRunning: true }))
    const { deps } = dependencies({ inspectRunning })
    const result = await switchAccountSource(deps, 'codex', 'account')
    expect(inspectRunning).toHaveBeenCalledWith('codex')
    expect(result.message).toBe('已改用当前账号，连接自检通过。Codex CLI、Codex 桌面端 仍在运行，需关闭后重新打开才会使用当前账号。')
    expect(result.runningTools?.codexDesktopRunning).toBe(true)
  })

  it('says the switch goes back to the official account when that is the target', async () => {
    const { deps } = dependencies({ inspectRunning: async () => running({ running: ['claude'] }) })
    const result = await switchAccountSource(deps, 'claude', 'official')
    expect(result.message).toBe('已切回官方账号，原来的配置已备份。Claude Code 仍在运行，需关闭后重新打开才会切换回官方账号。')
  })

  it('checks only after the config is written, and never before a rollback', async () => {
    const inspectRunning = vi.fn(async () => running())
    const { deps } = dependencies({ inspectRunning, checkConnection: async () => check(false, 'credential') })
    await expect(switchAccountSource(deps, 'claude', 'account')).rejects.toThrow(/已恢复到切换前的配置/)
    expect(inspectRunning).not.toHaveBeenCalled()
  })

  it('falls back to the unconditional reminder when the check itself fails', async () => {
    const { deps } = dependencies({ inspectRunning: async () => { throw new Error('denied') } })
    const result = await switchAccountSource(deps, 'gemini', 'account')
    expect(result.message).toContain('已打开的 Gemini CLI 需关闭后重新打开才会生效。')
    expect(result.runningTools).toBeUndefined()
  })
})
