import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { registerAntigravityHandlers } from './antigravity'
import type { IpcHandlerContext, TrustedIpcHandler } from './context'

const workspace = path.resolve('example-project')
const fingerprint = 'a'.repeat(64)

function fixture(caller?: 'agents') {
  const handlers = new Map<string, TrustedIpcHandler>()
  const service = { bindFollowKey: vi.fn(), openDesktop: vi.fn(), openCli: vi.fn(), switchSource: vi.fn() }
  const confirmNewLaunchWorkspace = vi.fn(async () => workspace)
  registerAntigravityHandlers({
    options: {},
    service: { antigravity: service, readStoredConfig: () => ({ workspace }) },
    accountService: { getSessionState: () => ({ account: { userId: 7 } }) },
    registerTrustedHandler: (channel: string, handler: TrustedIpcHandler) => handlers.set(channel, handler),
  } as unknown as IpcHandlerContext, { confirmNewLaunchWorkspace }, caller)
  async function invoke(channel: string, ...args: unknown[]) {
    return handlers.get('antigravity:' + channel)!({ sender: {} } as IpcMainInvokeEvent, ...args)
  }
  return { invoke, service, confirmNewLaunchWorkspace }
}

describe('Antigravity account confirmation arguments', () => {
  it('forwards guarded actions only from the in-process agents handlers', async () => {
    const { invoke, service } = fixture('agents')
    await invoke('open-desktop', fingerprint)
    await invoke('open-cli', workspace, fingerprint)
    await invoke('switch-source', 'account', true)
    expect(service.openDesktop).toHaveBeenCalledWith(expect.any(Function), undefined, fingerprint)
    expect(service.openCli).toHaveBeenCalledWith(workspace, expect.any(Function), undefined, fingerprint)
    expect(service.switchSource).toHaveBeenCalledWith('account', expect.any(Function), true)
  })

  it('refuses guards from classic IPC or malformed internal arguments before prompting or writing', async () => {
    for (const caller of [undefined, 'agents'] as const) {
      const { invoke, service, confirmNewLaunchWorkspace } = fixture(caller)
      const invalid = caller ? 'not-a-fingerprint' : fingerprint
      await expect(invoke('open-desktop', invalid)).rejects.toThrow('参数')
      await expect(invoke('open-cli', workspace, invalid)).rejects.toThrow('参数')
      await expect(invoke('switch-source', 'account', !caller)).rejects.toThrow('参数')
      await expect(invoke('switch-source', 'official', true)).rejects.toThrow('参数')
      expect(confirmNewLaunchWorkspace).not.toHaveBeenCalled()
      expect(service.openDesktop).not.toHaveBeenCalled()
      expect(service.openCli).not.toHaveBeenCalled()
      expect(service.switchSource).not.toHaveBeenCalled()
    }
  })
})
