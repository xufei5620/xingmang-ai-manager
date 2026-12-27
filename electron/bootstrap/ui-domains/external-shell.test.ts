import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDomainExternalShell } from './external-shell'

const system = vi.hoisted(() => ({ openPath: vi.fn(async () => ''), openExternal: vi.fn(async () => undefined) }))
vi.mock('electron', () => ({ shell: system }))

function launcher() {
  return { openPath: vi.fn(async () => undefined), openExternal: vi.fn(async () => undefined) }
}

describe('domain external shell', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('hands everything to Explorer when the process is elevated or nobody could tell', async () => {
    for (const windowsExecution of [
      { mode: 'trusted-only', highIntegrity: true }, { mode: 'same-user', highIntegrity: true }, { mode: 'same-user' },
    ] as const) {
      const brokered = launcher()
      const shell = createDomainExternalShell({ platform: 'win32', windowsExecution }, { brokered })
      await shell.openPath('D:\\素材')
      await shell.openExternal('https://example.com/')
      expect(brokered.openPath).toHaveBeenCalledExactlyOnceWith('D:\\素材')
      expect(brokered.openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/')
    }
    expect(system.openPath).not.toHaveBeenCalled()
    expect(system.openExternal).not.toHaveBeenCalled()
  })

  it('opens directly otherwise, so a comma in the name is not misread', async () => {
    const brokered = launcher()
    await createDomainExternalShell({ platform: 'win32', windowsExecution: { mode: 'same-user', highIntegrity: false } }, { brokered }).openPath('D:\\甲,乙')
    await createDomainExternalShell({ platform: 'darwin', windowsExecution: { mode: 'same-user' } }, { brokered }).openPath('/data/甲,乙')
    expect(system.openPath.mock.calls).toEqual([['D:\\甲,乙'], ['/data/甲,乙']])
    expect(brokered.openPath).not.toHaveBeenCalled()
  })

  it('reports a file the system could not open', async () => {
    system.openPath.mockResolvedValueOnce('Failed to open path')
    await expect(createDomainExternalShell({ platform: 'linux', windowsExecution: { mode: 'same-user' } }).openPath('/data/甲')).rejects.toThrow('Failed to open path')
  })
})
