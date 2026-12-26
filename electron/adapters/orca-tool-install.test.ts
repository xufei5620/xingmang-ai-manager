import { describe, expect, it, vi } from 'vitest'
import type { OrcaAdapterLease } from './orca'
import { createOrcaToolInstaller, type OrcaToolInstallHost } from './orca-tool-install'
import type { WorkbenchToolInstallation, WorkbenchToolState } from '../workbench-tool-state'

function state(installation: WorkbenchToolState['installation']): WorkbenchToolState {
  return { installation, configuration: 'official', officialCredentials: 'present' }
}

function fixture(subscribe?: OrcaToolInstallHost['remoteFeatures']['subscribe']) {
  let lease: OrcaAdapterLease | null = { siteId: 'xm', userId: 42, sessionRevision: 1 }
  const calls: string[] = []
  const cli = { claude: state('not-detected'), codex: state('not-detected'), grok: state('not-detected'),
    antigravity: state('not-detected'), dsh: state('installed') }
  const desktops = { claudeDesktop: state('not-detected'), codexDesktop: state('not-detected'),
    antigravity: state('not-detected'), workbuddy: state('installed') }
  const target = { isDestroyed: vi.fn(() => false), send: vi.fn() }
  const assertCanInstall = vi.fn(async () => {})
  const assertOn = vi.fn(async () => {})
  const isOff = vi.fn(() => false)
  const inspect = vi.fn(async () => ({ cli, desktops }))
  const terminal = vi.fn(async (id: keyof typeof cli): Promise<WorkbenchToolInstallation> => cli[id].installation)
  const services: OrcaToolInstallHost['service'] = {
    workbenchInstall: {
      installed: async id => cli[id].installation === 'installed',
      async cli(id, output, check) {
        await check()
        calls.push(id)
        output.send('cli:install-progress', { provider: id, percent: 50 })
        cli[id] = state('installed')
      },
      async claudeDesktop(_target, check) {
        await check()
        calls.push('claudeDesktop')
        desktops.claudeDesktop = state('installed')
      },
      async codexDesktop(_target, check) {
        await check()
        calls.push('codexDesktop')
        desktops.codexDesktop = state('installed')
      },
    },
    antigravity: {
      async installForWorkbench(part, check, report) {
        await check()
        calls.push(part === 'cli' ? 'antigravityCli' : 'antigravityDesktop')
        report?.({ target: part, phase: 'downloading', percent: 50 })
        return (part === 'cli' ? cli : desktops).antigravity = state('installed')
      },
    },
  }
  const install = createOrcaToolInstaller({
    currentLease: () => lease,
    inspect,
    inspectTerminalForInstall: terminal,
    remoteFeatures: { assertOn, isOff, subscribe },
    installAccountCheck: { assertCanInstall },
    service: services,
  })
  return { install, cli, desktops, target, calls, services, inspect, terminal, assertCanInstall, assertOn, isOff,
    session(next: OrcaAdapterLease | null) { lease = next } }
}

describe('workbench install without external configuration consent', () => {
  it.each([
    ['codex', 'desktop'], ['claude', 'desktop'], ['antigravity', 'desktop'],
    ['codex', 'cli'], ['claude', 'cli'], ['grok', 'cli'],
  ] as const)('stops the %s %s transfer on session change or window close and releases observers', async (id, choice) => {
    vi.useFakeTimers()
    const unsubscribe = vi.fn()
    const f = fixture(() => unsubscribe)
    async function transfer(signal?: AbortSignal): Promise<never> {
      if (!signal) throw new Error('missing request signal')
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    try {
      f.services.workbenchInstall!.codexDesktop = (_target, _check, signal) => transfer(signal)
      f.services.workbenchInstall!.claudeDesktop = (_target, _check, signal) => transfer(signal)
      f.services.workbenchInstall!.cli = (_id, _target, _check, _installed, signal) => transfer(signal)
      f.services.antigravity!.installForWorkbench = (_part, _check, _progress, _current, signal) => transfer(signal)
      const done = f.install(id, choice, f.target).catch(error => error)
      await vi.advanceTimersByTimeAsync(0)
      if (id === 'claude') f.target.isDestroyed.mockReturnValue(true)
      else f.session({ siteId: 'xm', userId: 42, sessionRevision: 2 })
      await vi.advanceTimersByTimeAsync(200)
      expect(await done).toMatchObject({ message: expect.stringContaining('登录状态已变化') })
      expect(unsubscribe).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a revoked CLI transfer stopped even if the feature is re-enabled before the installer returns', async () => {
    let notify = () => {}
    const unsub = vi.fn()
    const f = fixture(listener => {
      notify = () => listener(['install:grok'])
      return unsub
    })
    f.services.workbenchInstall!.cli = async (_id, output, _check, _installed, signal) => {
      f.isOff.mockReturnValue(true)
      notify()
      f.isOff.mockReturnValue(false)
      expect(signal?.aborted).toBe(true)
      output.send('cli:install-progress', { state: 'success' })
    }
    await expect(f.install('grok', 'cli', f.target)).rejects.toThrow('Grok')
    expect(f.target.send).not.toHaveBeenCalled()
    expect(unsub).toHaveBeenCalledOnce()
  })

  it('does not turn a committed Grok installation into a failure during cleanup', async () => {
    let notify = () => {}
    const unsubscribe = vi.fn()
    const f = fixture(listener => {
      notify = () => listener(['install:grok'])
      return unsubscribe
    })
    f.services.workbenchInstall!.cli = async (_id, output, _check, _installed, signal, committed) => {
      committed?.()
      f.session(null)
      notify()
      output.send('cli:install-progress', { state: 'success' })
      expect(signal?.aborted).toBe(false)
    }
    await expect(f.install('grok', 'cli', f.target)).resolves.toBeUndefined()
    expect(f.target.send).not.toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('releases a revoked CLI transfer without waiting for the shared account check', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const unsubscribe = vi.fn()
    const f = fixture(() => unsubscribe)
    f.assertCanInstall.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve }))
    try {
      const job = f.install('codex', 'cli', f.target).catch(error => error)
      await vi.advanceTimersByTimeAsync(0)
      f.session(null)
      await vi.advanceTimersByTimeAsync(200)
      expect(unsubscribe).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
      expect(await job).toMatchObject({ message: expect.stringContaining('登录状态已变化') })
      expect(f.calls).toEqual([])
    } finally {
      release()
      vi.useRealTimers()
    }
  })

  it('cancels the active agy CLI immediately when its feature turns off and unsubscribes', async () => {
    let notify = () => {}
    const unsub = vi.fn()
    const f = fixture(listener => {
      notify = () => listener(['install:antigravityCli'])
      return unsub
    })
    f.services.antigravity!.installForWorkbench = async (_part, _check, _progress, _current, signal, download) => {
      expect(download).toBeTypeOf('function')
      await download!()
      expect(f.terminal).not.toHaveBeenCalled()
      f.isOff.mockReturnValue(true)
      notify()
      expect(signal?.aborted).toBe(true)
      throw signal!.reason
    }
    await expect(f.install('antigravity', 'cli', f.target)).rejects.toThrow(/Antigravity/)
    expect(unsub).toHaveBeenCalledOnce()
  })

  it.each([
    ['claude', ['claude', 'claudeDesktop']], ['codex', ['codex', 'codexDesktop']],
    ['antigravity', ['antigravityCli', 'antigravityDesktop']], ['grok', ['grok']],
  ] as const)('installs only the supported components of %s once', async (id, expected) => {
    const f = fixture()
    await f.install(id, 'recommended', f.target)
    expect(f.calls).toEqual(expected)
    for (const key of expected) expect(f.assertOn).toHaveBeenCalledWith('install:' + key, expect.any(String))
    const count = f.assertCanInstall.mock.calls.length
    expect(count).toBeGreaterThan(0)
    await f.install(id, 'recommended', f.target)
    expect(f.calls).toEqual(expected)
    expect(f.assertCanInstall).toHaveBeenCalledTimes(count)
    expect(f.cli[id].configuration).toBe('official')
  })

  it('preserves a signed-in Codex installation and only fills the missing component', async () => {
    const f = fixture()
    const original = f.cli.codex = state('installed')
    await f.install('codex', 'recommended', f.target)
    expect(f.calls).toEqual(['codexDesktop'])
    expect(f.cli.codex).toBe(original)
    expect(f.target.send).not.toHaveBeenCalled()
    f.cli.codex = state('not-detected')
    await f.install('codex', 'recommended', f.target)
    expect(f.calls).toEqual(['codexDesktop', 'codex'])
    expect(f.target.send).toHaveBeenCalledWith('cli:install-progress', { provider: 'codex', percent: 50 })
  })

  it('supports installing only the terminal or only the desktop', async () => {
    const f = fixture()
    await f.install('antigravity', 'desktop', f.target)
    await f.install('claude', 'cli', f.target)
    expect(f.calls).toEqual(['antigravityDesktop', 'claude'])
    expect(f.target.send).toHaveBeenCalledWith('antigravity:install-progress', expect.objectContaining({ percent: 50 }))
  })

  it.each(['workbuddy', 'dsh', 'gemini', 'cursor', 'claude-agent-teams', '__proto__', null])('rejects %s before reaching a managed download', async (id) => {
    const f = fixture()
    await expect(f.install(id, 'recommended', f.target)).rejects.toThrow()
    expect(f.inspect).not.toHaveBeenCalled()
    expect(f.calls).toEqual([])
  })

  it('rejects Grok desktop and unknown choices', async () => {
    const f = fixture()
    await expect(f.install('grok', 'desktop', f.target)).rejects.toThrow()
    await expect(f.install('codex', 'all', f.target)).rejects.toThrow()
    expect(f.calls).toEqual([])
  })

  it('skips an unsupported desktop only in the recommended bundle', async () => {
    const f = fixture()
    f.desktops.codexDesktop = state('unsupported')
    await f.install('codex', 'recommended', f.target)
    await expect(f.install('codex', 'desktop', f.target)).rejects.toThrow()
    expect(f.calls).toEqual(['codex'])
  })

  it.each(['unknown', 'failed'] as const)('does not treat %s as a missing installation', async status => {
    const f = fixture()
    f.cli.codex = state(status)
    await expect(f.install('codex', 'recommended', f.target)).rejects.toThrow()
    expect(f.calls).toEqual([])
  })

  it('refreshes the second component after the first one finishes', async () => {
    const f = fixture()
    f.services.workbenchInstall!.cli = async () => {
      f.calls.push('codex')
      f.desktops.codexDesktop = state('installed')
    }
    await f.install('codex', 'recommended', f.target)
    expect(f.calls).toEqual(['codex'])
  })

  it('enforces the account and remote checks including a mid-request shutdown', async () => {
    const f = fixture()
    f.assertCanInstall.mockRejectedValueOnce(new Error('请先充值'))
    await expect(f.install('claude', 'cli', f.target)).rejects.toThrow('请先充值')
    f.assertOn.mockRejectedValueOnce(new Error('暂不可用'))
    await expect(f.install('codex', 'cli', f.target)).rejects.toThrow('暂不可用')
    f.assertCanInstall.mockImplementationOnce(async () => { f.isOff.mockReturnValue(true) })
    await expect(f.install('antigravity', 'cli', f.target)).rejects.toThrow()
    expect(f.calls).toEqual([])
  })

  it.each([null, { siteId: 'api', userId: 42, sessionRevision: 1 },
    { siteId: 'xm', userId: 43, sessionRevision: 1 }, { siteId: 'xm', userId: 42, sessionRevision: 2 }] as const)(
    'stops forwarding progress or installing the next part after a session change to %j', async next => {
      const f = fixture()
      f.services.workbenchInstall!.cli = async (_id, output, check) => {
        await check()
        f.session(next)
        output.send('cli:install-progress', { percent: 70 })
      }
      await expect(f.install('codex', 'recommended', f.target)).rejects.toThrow()
      expect(f.target.send).not.toHaveBeenCalled()
      expect(f.calls).toEqual([])
    })

  it('revokes the live installer target after a feature change and withholds any further progress', async () => {
    const f = fixture()
    let blocked = false
    f.services.workbenchInstall!.cli = async (_id, output, check) => {
      await check()
      expect(output.isDestroyed()).toBe(false)
      f.isOff.mockReturnValue(true)
      blocked = output.isDestroyed()
      output.send('cli:install-progress', { percent: 80 })
    }
    await expect(f.install('codex', 'recommended', f.target)).rejects.toThrow()
    expect(blocked).toBe(true)
    expect(f.target.send).not.toHaveBeenCalled()
    expect(f.calls).toEqual([])
  })

  it('checks the active feature again before handing an Antigravity installer to the OS', async () => {
    const f = fixture()
    let stopped = false
    f.services.antigravity!.installForWorkbench = async (_part, check, _progress, assertCurrent) => {
      await check()
      f.isOff.mockReturnValue(true)
      try { assertCurrent?.() } catch (error) { stopped = true; throw error }
      return state('installed')
    }
    await expect(f.install('antigravity', 'desktop', f.target)).rejects.toThrow()
    expect(stopped).toBe(true)
  })

  it('rechecks the selected Orca command independently from the fixed system command', async () => {
    const f = fixture()
    const answers: boolean[] = []
    f.services.workbenchInstall!.cli = async (_id, _output, check, installed) => {
      await check()
      if (!installed) return
      answers.push(await installed())
      f.cli.codex = state('installed')
      answers.push(await installed())
      f.cli.codex = state('failed')
      await expect(installed()).rejects.toThrow('检测未完成')
    }
    await f.install('codex', 'cli', f.target)
    expect(answers).toEqual([false, true])
    expect(f.terminal).toHaveBeenCalledTimes(3)
    expect(f.inspect).toHaveBeenCalledOnce()
  })

  it('blocks the installer after a change during the eligibility check', async () => {
    const f = fixture()
    const cli = vi.spyOn(f.services.workbenchInstall!, 'cli')
    f.assertCanInstall.mockImplementationOnce(async () => { f.session(null) })
    await expect(f.install('codex', 'cli', f.target)).rejects.toThrow()
    expect(cli).not.toHaveBeenCalled()
    await expect(f.install('claude', 'cli', f.target)).rejects.toThrow()
    expect(f.calls).toEqual([])
  })

  it('joins matching clicks in one window and rejects a different selection', async () => {
    const f = fixture()
    const first = f.install('claude', 'recommended', f.target)
    const second = f.install('claude', 'recommended', f.target)
    const other = f.install('claude', 'desktop', f.target)
    await expect(other).rejects.toThrow()
    await Promise.all([first, second])
    expect(f.calls).toEqual(['claude', 'claudeDesktop'])
  })
})
