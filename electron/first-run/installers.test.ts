import { describe, expect, it, vi } from 'vitest'
import { installationQueueWaitingMessage } from '../installation-queue-copy'
import { createCliInstaller, createHarnessInstaller, type FirstRunInstallProgress } from './installers'

describe('first run installers', () => {
  it('reports the runtime and the tool as separate steps', async () => {
    const progress: FirstRunInstallProgress[] = []
    const installer = createHarnessInstaller({
      platform: 'win32',
      harness: {
        inspect: async () => ({ installedVersion: null, nodeVersion: 'v20.0.0', ready: false }),
        install: async (_work, target) => {
          target.send('runtime:node-install-progress', { phase: 'downloading', percent: 41.6 })
          target.send('runtime:node-install-progress', { phase: 'installing', percent: 90 })
          target.send('runtime:node-install-progress', { phase: 'complete', percent: 100 })
          target.send('harness:install-progress', { phase: 'downloading', percent: 63 })
          target.send('harness:install-progress', { phase: 'verifying', percent: null })
          return { installedVersion: '1', nodeVersion: 'v24.22.3', ready: true }
        },
      },
    })
    expect(await installer.needsElevation()).toBe(true)
    await installer.install({ signal: new AbortController().signal, onProgress: (value) => progress.push(value) })
    expect(progress).toEqual([
      { phase: 'checking', step: 'runtime' },
      { phase: 'installing-runtime', step: 'runtime', percent: 42 },
      { phase: 'installing-runtime', step: 'runtime', percent: null },
      { phase: 'installing-runtime', step: 'runtime', percent: null },
      { phase: 'installing-tool', step: 'download', percent: 63 },
      { phase: 'installing-tool', step: 'install', percent: null },
    ])
  })

  it('hands its own stop signal to the tool install and starts nothing once stopped', async () => {
    const controller = new AbortController()
    const status = { installedVersion: '1', nodeVersion: 'v24.22.3', ready: true }
    const install = vi.fn(async (work: { signal: AbortSignal; isCurrent(): boolean }) => {
      expect(work.isCurrent()).toBe(true)
      controller.abort(new Error('stopped'))
      expect(work.isCurrent()).toBe(false)
      work.signal.throwIfAborted()
      return status
    })
    const installer = createHarnessInstaller({ platform: 'linux', harness: { inspect: async () => status, install } })
    await expect(installer.install({ signal: controller.signal, onProgress: () => undefined })).rejects.toThrow('stopped')
    await expect(installer.install({ signal: controller.signal, onProgress: () => undefined })).rejects.toThrow('stopped')
    expect(install).toHaveBeenCalledTimes(1)
  })

  it('asks for permission only on Windows without a supported Node.js', async () => {
    const harness = { inspect: async () => ({ installedVersion: null, nodeVersion: 'v24.22.3', ready: false }), install: vi.fn() }
    expect(await createHarnessInstaller({ platform: 'win32', harness }).needsElevation()).toBe(false)
    const missing = { ...harness, inspect: async () => ({ installedVersion: null, nodeVersion: null, ready: false }) }
    expect(await createHarnessInstaller({ platform: 'darwin', harness: missing }).needsElevation()).toBe(false)
  })

  it('translates command line tool progress and ignores other tools', async () => {
    const progress: FirstRunInstallProgress[] = []
    const cancel = vi.fn(() => ({ cancelled: true, reason: null }))
    const controller = new AbortController()
    const installer = createCliInstaller({
      provider: 'codex', needsElevation: async () => false, cancel,
      installCli: async (_provider, target) => {
        target.send('cli:install-progress', { provider: 'codex', state: 'output', message: installationQueueWaitingMessage })
        target.send('cli:install-progress', { provider: 'claude', state: 'output', message: 'x', percent: 80 })
        target.send('cli:install-progress', { provider: 'codex', state: 'output', message: 'x', percent: 12, stage: 'download' })
        target.send('cli:install-progress', { provider: 'codex', state: 'output', message: 'x', stage: 'final-check' })
        controller.abort()
      },
    })
    await installer.install({ signal: controller.signal, onProgress: (value) => progress.push(value) })
    expect(progress).toEqual([
      { phase: 'checking', step: 'runtime' },
      { phase: 'queued', step: 'runtime', percent: null },
      { phase: 'installing-tool', step: 'download', percent: 12 },
      { phase: 'installing-tool', step: 'install', percent: null },
    ])
    expect(cancel).toHaveBeenCalledWith('codex')
  })
})
