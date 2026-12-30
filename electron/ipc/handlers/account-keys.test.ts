import { describe, expect, it, vi } from 'vitest'
import { registerAccountKeyHandlers } from './account-keys'
import type { IpcHandlerContext } from './context'
import type { AccountToolSetupPorts } from '../../account-tool-setup-service'
import { syncXingmangAiSkill } from '../../xingmang-ai-skill'

vi.mock('../../account-cli-provisioner', () => ({
  syncManagedCliKeySummary: async () => ({ ready: [], failed: [] }),
}))
vi.mock('../../xingmang-ai-skill', async importOriginal => ({
  ...await importOriginal<typeof import('../../xingmang-ai-skill')>(),
  syncXingmangAiSkill: vi.fn(async () => ({ ready: true })),
}))

describe('image skill account selection', () => {
  it('honors the agents guard before provisioning the shared image skill and keeps classic sync intact', async () => {
    const bind = vi.fn<(ports: AccountToolSetupPorts | null) => void>()
    const context = {
      options: { xingmangAiSkill: { userHome: 'unused', bundledRoot: 'unused' }, runtimeLog: { log: vi.fn() } },
      service: {
        accountToolSetup: { bind, accountChanged: vi.fn() },
        getConfig: () => ({ providers: { codex: { baseUrl: 'https://example.invalid/v1' } } }),
        readStoredConfig: () => ({}),
      },
      registerTrustedHandler: vi.fn(),
      accountSessionReady: Promise.resolve(),
    } as unknown as IpcHandlerContext
    const auto = vi.fn(async () => undefined)
    const stop = registerAccountKeyHandlers(context, auto)
    const agents = bind.mock.calls[0][0]!
    expect(await agents.syncKeys()).toEqual({ ready: [], failed: [] })
    expect(syncXingmangAiSkill).not.toHaveBeenCalled()
    expect(auto).toHaveBeenCalledOnce()
    stop()
    const dispose = registerAccountKeyHandlers(context)
    await bind.mock.calls.at(-1)![0]!.syncKeys()
    expect(syncXingmangAiSkill).toHaveBeenCalledOnce()
    dispose()
  })
})
