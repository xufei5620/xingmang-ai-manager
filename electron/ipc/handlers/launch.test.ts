import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { createAccountWorkGate } from '../../account-work-gate'
import { createRemoteFeatureGate } from '../../remote-feature-gate'
import type { IpcHandlerContext } from './context'
import { registerLaunchHandlers } from './launch'

const dialog = vi.hoisted(() => ({ showMessageBox: vi.fn(), showOpenDialog: vi.fn() }))
vi.mock('electron', () => ({ dialog, BrowserWindow: { fromWebContents: () => null } }))

function fixture() {
  const event = { sender: {} } as IpcMainInvokeEvent
  const service = {
    launchProvider: vi.fn(async () => ({})),
    launchCodexDesktop: vi.fn(async () => ({})),
    readStoredConfig: vi.fn(),
    updateStoredConfig: vi.fn(),
  }
  const accountWork = createAccountWorkGate({ assertReady() {}, revision: () => 1 })
  const remoteFeatures = createRemoteFeatureGate()
  const probe = vi.fn(async (_workspace: string) => undefined)
  const registerTrustedHandler = vi.fn()
  const guard = registerLaunchHandlers({
    registerTrustedHandler, service,
    options: { accountWork, remoteFeatures, workspaceWriteCheck: { platform: 'win32', probe }, runtimeLog: { log: vi.fn() } },
  } as unknown as IpcHandlerContext)
  const project = { workspace: path.resolve(os.tmpdir(), 'example-project'), verify: vi.fn(async () => undefined) }
  return { event, service, accountWork, remoteFeatures, probe, guard, registerTrustedHandler, project }
}

beforeEach(() => {
  dialog.showMessageBox.mockReset()
  dialog.showOpenDialog.mockReset()
})

describe('host-only project launch', () => {
  it('keeps the verified project out of legacy IPC and never reads or replaces the remembered path', async () => {
    const { event, service, guard, project, registerTrustedHandler, probe } = fixture()
    expect(registerTrustedHandler.mock.calls.map(([name]) => name)).toEqual([
      'workspace:choose', 'repository:get-context', 'cli:launch', 'desktop:launch-codex',
    ])
    await guard.launchProject(event, 'codex', 'open', project)
    expect(project.verify).toHaveBeenCalled()
    expect(probe).toHaveBeenCalledWith(project.workspace)
    expect(service.launchProvider).toHaveBeenCalledWith('codex', project.workspace, 'new', null,
      expect.objectContaining({ run: expect.any(Function) }), expect.any(Function))
    expect(service.readStoredConfig).not.toHaveBeenCalled()
    expect(service.updateStoredConfig).not.toHaveBeenCalled()
  })

  it('keeps the restart intent and reports a read-only project to the desktop caller', async () => {
    const { event, service, guard, project, probe } = fixture()
    probe.mockRejectedValue(Object.assign(new Error('read only'), { code: 'EROFS' }))
    await expect(guard.launchProject(event, 'codex-desktop', 'restart', project)).resolves.toEqual({ workspaceReadOnly: true })
    expect(service.launchCodexDesktop).toHaveBeenCalledWith('restart', event.sender, {
      accountWork: expect.objectContaining({ run: expect.any(Function) }),
      project: expect.objectContaining({ workspace: project.workspace, verify: expect.any(Function) }),
    })
    expect(service.launchProvider).not.toHaveBeenCalled()
  })

  it.each(['claude', 'codex-desktop'] as const)('never offers to replace the sensitive folder for %s', async tool => {
    const { event, service, guard, project, probe } = fixture()
    dialog.showMessageBox.mockResolvedValue({ response: 0 })
    await expect(guard.launchProject(event, tool, 'open', { ...project, workspace: os.homedir() })).resolves.toEqual({ declined: true })
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ buttons: ['暂不打开', '仍然打开'] }))
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(service.launchProvider).not.toHaveBeenCalled()
    expect(service.launchCodexDesktop).not.toHaveBeenCalled()
    expect(service.updateStoredConfig).not.toHaveBeenCalled()
  })

  it('never creates a replacement when the project refuses writes', async () => {
    const { event, service, guard, project, probe } = fixture()
    probe.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EPERM' }))
    dialog.showMessageBox.mockResolvedValue({ response: 0 })
    await expect(guard.launchProject(event, 'claude', 'open', project)).resolves.toEqual({ declined: true })
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ buttons: ['暂不打开', '照常打开'] }))
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    expect(service.launchProvider).not.toHaveBeenCalled()
    expect(service.updateStoredConfig).not.toHaveBeenCalled()
  })

  it('refuses a changed account while waiting for confirmation even when the user agrees', async () => {
    const { event, service, guard, project, accountWork } = fixture()
    dialog.showMessageBox.mockImplementation(async () => {
      accountWork.abortQueued()
      return { response: 1 }
    })
    await expect(guard.launchProject(event, 'codex-desktop', 'open', { ...project, workspace: os.homedir() }))
      .rejects.toThrow('账号刚刚切换')
    expect(service.launchCodexDesktop).not.toHaveBeenCalled()
  })

  it.each(['codex', 'claude', 'codex-desktop'] as const)('checks the remote switch for %s before prompting', async tool => {
    const { event, service, guard, project, remoteFeatures } = fixture()
    remoteFeatures.update([tool === 'codex-desktop' ? 'launch:codexDesktop' : `launch:${tool}`])
    await expect(guard.launchProject(event, tool, 'open', { ...project, workspace: os.homedir() })).rejects.toThrow()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(service.launchProvider).not.toHaveBeenCalled()
    expect(service.launchCodexDesktop).not.toHaveBeenCalled()
  })

  it('rejects a malformed path instead of falling back to the default', async () => {
    const { event, guard, project, service, probe } = fixture()
    await expect(guard.launchProject(event, 'claude', 'open', { ...project, workspace: '' })).rejects.toThrow('项目文件夹路径')
    expect(service.readStoredConfig).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(service.launchProvider).not.toHaveBeenCalled()
  })
})
