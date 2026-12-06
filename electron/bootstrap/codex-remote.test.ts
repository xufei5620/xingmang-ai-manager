import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readMainWiringSource } from './main-source.test-support'
import { createCodexRemote, isAlwaysElevatedWindowsAccount, resolveCodexRemoteAvailability } from './codex-remote'

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false } }))

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('codex-remote bootstrap availability', () => {
  it('allows ordinary accounts on macOS and Linux', () => {
    expect(resolveCodexRemoteAvailability('darwin', { mode: 'trusted-only' }, () => 501)).toBeNull()
    expect(resolveCodexRemoteAvailability('linux', { mode: 'same-user' }, () => 1000)).toBeNull()
    expect(resolveCodexRemoteAvailability('darwin', { mode: 'same-user' }, undefined)).toBeNull()
  })

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('uses process.getuid by default on POSIX', () => {
    expect(resolveCodexRemoteAvailability('darwin', { mode: 'same-user' })).toBeNull()
    expect(resolveCodexRemoteAvailability('linux', { mode: 'same-user' })).toBeNull()
  })

  it('blocks remote control when running as root (uid 0) on macOS or Linux', () => {
    const expected = '星芒正以管理员身份运行，为保障安全，此时无法开启遥控。请以普通方式重新打开星芒。'
    expect(resolveCodexRemoteAvailability('darwin', { mode: 'same-user' }, () => 0)).toBe(expected)
    expect(resolveCodexRemoteAvailability('linux', { mode: 'same-user' }, () => 0)).toBe(expected)
  })

  it('ignores getuid on Windows and relies on the Windows token probe instead', () => {
    expect(resolveCodexRemoteAvailability('win32', { mode: 'same-user', highIntegrity: false }, () => 0)).toBeNull()
  })

  it('opens on Windows once the integrity label says this is not an administrator', () => {
    expect(resolveCodexRemoteAvailability('win32', { mode: 'same-user', highIntegrity: false })).toBeNull()
  })

  it('keeps remote control off when the customer chose "run as administrator"', () => {
    expect(resolveCodexRemoteAvailability('win32', { mode: 'trusted-only', highIntegrity: true })).toBe(
      '星芒正以管理员身份运行，为保障安全，此时无法开启遥控。请以普通方式重新打开星芒。',
    )
    expect(resolveCodexRemoteAvailability('win32', { mode: 'trusted-only', highIntegrity: false })).toContain('正以管理员身份运行')
    expect(resolveCodexRemoteAvailability('win32', { mode: 'trusted-only' })).toContain('正以管理员身份运行')
    expect(resolveCodexRemoteAvailability('win32', { mode: 'trusted-only', highIntegrity: true, probeFailure: { reason: 'timeout', detail: '' } })).toContain('正以管理员身份运行')
  })

  // yoyo typed his consent on 2026-11-20: an account that runs everything at High
  // integrity by itself (built-in Administrator, UAC off) has no elevation boundary
  // to protect, and "reopen normally" can never work there.
  it('opens on a Windows account that is an administrator by itself', () => {
    expect(resolveCodexRemoteAvailability('win32', { mode: 'same-user', highIntegrity: true })).toBeNull()
  })

  it('does not treat a failed elevation probe as an account that is an administrator by itself', () => {
    expect(resolveCodexRemoteAvailability('win32', { mode: 'same-user', highIntegrity: true, probeFailure: { reason: 'timeout', detail: '' } })).toBe(
      '无法确认星芒是否以管理员身份运行，为保障安全，此时无法开启遥控。请以普通方式重新打开星芒后重试。',
    )
  })

  // #1407 P2-5: an unreadable label is not proof of an ordinary user. same-user is
  // then a fallback that keeps CLI installs working, not a verdict on elevation.
  it('stays off on Windows when it cannot tell whether this is an administrator', () => {
    expect(resolveCodexRemoteAvailability('win32', { mode: 'same-user' })).toBe(
      '无法确认星芒是否以管理员身份运行，为保障安全，此时无法开启遥控。请以普通方式重新打开星芒后重试。',
    )
  })
})

describe('isAlwaysElevatedWindowsAccount', () => {
  it('is true only for a same-user High integrity token the probe settled', () => {
    expect(isAlwaysElevatedWindowsAccount('win32', { mode: 'same-user', highIntegrity: true })).toBe(true)
  })

  it('is false for every other startup verdict', () => {
    expect(isAlwaysElevatedWindowsAccount('win32', { mode: 'same-user', highIntegrity: false })).toBe(false)
    expect(isAlwaysElevatedWindowsAccount('win32', { mode: 'same-user' })).toBe(false)
    expect(isAlwaysElevatedWindowsAccount('win32', { mode: 'same-user', highIntegrity: true, probeFailure: { reason: 'failed', detail: '' } })).toBe(false)
    expect(isAlwaysElevatedWindowsAccount('win32', { mode: 'trusted-only', highIntegrity: true })).toBe(false)
    expect(isAlwaysElevatedWindowsAccount('darwin', { mode: 'same-user', highIntegrity: true })).toBe(false)
    expect(isAlwaysElevatedWindowsAccount('linux', { mode: 'same-user', highIntegrity: true })).toBe(false)
  })
})

describe('createCodexRemote root guard and main-process wiring', () => {
  it('marks remote control unavailable and refuses enabling a channel when getuid returns 0 on macOS', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-codex-remote-bootstrap-'))
    temporaryDirectories.push(root)
    const remote = createCodexRemote({
      managerDataDirectory: path.join(root, 'data'),
      runtimeLog: { log: vi.fn() } as never,
      fetch: vi.fn(),
      appVersion: '0.2.25',
      homeDirectory: path.join(root, 'home'),
      codexEnv: {},
      providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
      windowsExecution: { mode: 'same-user' },
      enqueueLaunch: (launch) => launch(),
      onStateChanged: () => undefined,
      platform: 'darwin',
      getuid: () => 0,
    })
    try {
      const snapshot = await remote.snapshot()
      expect(snapshot.available).toBe(false)
      expect(snapshot.unavailableReason).toBe('星芒正以管理员身份运行，为保障安全，此时无法开启遥控。请以普通方式重新打开星芒。')
      await expect(remote.setChannelEnabled('feishu', true)).rejects.toThrow('星芒正以管理员身份运行')
    } finally {
      remote.dispose()
    }
  })

  it('wires account switches and Codex config changes in main.ts to resetCodexSession', () => {
    const main = readMainWiringSource()
    expect(main).toContain('resetCodexRemoteSession = (reason) => codexRemote.resetCodexSession(reason)')
    expect(main).toContain("resetCodexRemoteSession('account-changed')")
    expect(main).toContain("onCodexConfigChanged: () => resetCodexRemoteSession('config-changed')")
  })
})
