import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { CliStatus, ToolUninstallResult } from '../../../../electron/ipc-contract'
import { createLatestRequest } from '../../latest-request'
import { Confirm } from '../../ui'
import type { PendingConfirmation, ToolsApi } from '../app/runtime-context'
import { managedSwitchConfirmation } from './managed-switch'
import { useToolInstall } from './useToolInstall'

const targetId = 'a'.repeat(64)
const removedDirectory = '用户文件夹\\.local\\bin'
const remainingDirectory = 'D:\\Tools\\claude'
const removed = { outcome: 'uninstalled', previousVersion: '1.0.0', removedDirectory } as const

function fixture(result: ToolUninstallResult, external = true) {
  const capability: CliStatus['uninstall'] = { available: true, reason: null, manualCommand: null, external, targetId, displayDirectory: removedDirectory }
  const cli = { installed: true, installSource: 'native', uninstall: capability, installDirectory: 'C:\\Users\\private-name\\.local\\bin',
    path: 'C:\\Users\\private-name\\.local\\bin\\claude.exe', version: '1.0.0' }
  const uninstall = vi.fn<ToolsApi['uninstall']>().mockResolvedValue(result)
  const read = vi.fn()
  const accountEpoch = createLatestRequest()
  const install = vi.fn()
  const show = vi.fn()
  const refresh = vi.fn().mockResolvedValue(undefined)
  let confirmation!: PendingConfirmation
  const options = {
    toolbox: {
      jobs: {}, refresh,
      snapshot: {
        platform: { cliInstall: { claude: 'managed' }, codexDesktop: { launch: false } },
        config: { providers: { claude: {}, codex: {}, grok: {} } },
        system: { clis: { claude: cli, codex: {}, grok: {} }, runtime: { node: { installed: true }, npm: { installed: true } } },
      },
      run: async (_id: string, _label: string, work: (report: () => void) => Promise<void>) => { await work(() => undefined); return true },
    },
    toolsApi: { uninstall, install, read }, toast: { show }, refreshRecent: vi.fn(), accountEpoch,
    session: { authenticated: false }, mounted: { current: true }, offlineNow: { current: false },
    setConfirmation: (value: PendingConfirmation) => { confirmation = value },
  } as unknown as Parameters<typeof useToolInstall>[0]
  let actions!: ReturnType<typeof useToolInstall>
  let switching: ReturnType<typeof actions.install> | undefined
  function Probe({ switchInstall }: { switchInstall: boolean }) {
    actions = useToolInstall(options)
    if (switchInstall && !switching) switching = actions.install('claude', '2.0.0')
    return null
  }
  return {
    capability, uninstall, install, show, refresh, read, accountEpoch,
    oldSnapshot(patch: Partial<CliStatus> = {}) {
      const fresh = { ...cli, uninstall: { ...capability }, ...patch }
      delete capability.targetId
      delete capability.external
      delete capability.displayDirectory
      read.mockResolvedValue({ snapshot: { system: { clis: { claude: fresh } } }, failures: [] })
    },
    async rescan(then?: (actions: ReturnType<typeof useToolInstall>) => void) {
      renderToStaticMarkup(<Probe switchInstall={false} />)
      const scanning = actions.requestUninstall('claude')
      then?.(actions)
      await scanning
      return confirmation
    },
    rescanForSwitch() {
      renderToStaticMarkup(<Probe switchInstall />)
      return { prompt: actions.managedSwitch, switching }
    },
    request(id: 'claude' | 'codexDesktop' = 'claude') {
      renderToStaticMarkup(<Probe switchInstall={false} />)
      actions.requestUninstall(id)
      return confirmation
    },
    switchInstall() {
      renderToStaticMarkup(<Probe switchInstall />)
      const prompt = actions.managedSwitch!
      return { prompt, switching, props: managedSwitchConfirmation(prompt.version, prompt.target) }
    },
  }
}

describe('uninstalling a single confirmed copy', () => {
  it('shows the selected folder and requires an explicit opt-in for an external copy', () => {
    const pending = fixture(removed).request()
    const html = renderToStaticMarkup(<Confirm {...pending} okLabel={pending.label} onOk={() => undefined} />)
    expect(html).toContain(removedDirectory)
    expect(html).not.toContain('private-name')
    expect(html).toContain('只卸载')
    expect(html).toContain('其他副本')
    expect(html).toContain('配置和历史会话')
    expect(html).toContain('type="checkbox"')
    expect(html).not.toContain('checked=""')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*><span>卸载 Claude Code/)
    expect(fixture(removed, false).request().requireAck).toBeFalsy()
  })

  it('sends only the target seen at confirmation, even if the selected copy changes', async () => {
    const harness = fixture({ ...removed, remainingDirectory })
    const pending = harness.request()
    harness.capability.targetId = 'b'.repeat(64)
    expect(pending.confirmationKey).not.toBe(harness.request().confirmationKey)
    await pending.work()
    expect(harness.uninstall.mock.calls).toEqual([['claude', { targetId }]])
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining(removedDirectory), 'ok')
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining(remainingDirectory), 'ok')
  })

  it('hides the login name if only the original installation directory is available', () => {
    const harness = fixture(removed)
    delete harness.capability.displayDirectory
    const html = renderToStaticMarkup(<>{harness.request().body}</>)
    expect(html).toContain(removedDirectory)
    expect(html).not.toContain('private-name')
  })

  it('does not downgrade an incomplete selection to an untargeted uninstall', () => {
    const harness = fixture(removed)
    delete harness.capability.targetId
    expect(harness.request()).toBeUndefined()
    expect(harness.uninstall).not.toHaveBeenCalled()
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining('重新检测'), 'warn')
  })

  it('rescans an old snapshot and requires a new opt-in before handing off the exact copy', async () => {
    const harness = fixture({ outcome: 'delegated', previousVersion: '1.0.0' })
    harness.oldSnapshot()
    const pending = await harness.rescan()
    expect(harness.read.mock.calls).toEqual([[true]])
    expect(harness.uninstall).not.toHaveBeenCalled()
    const html = renderToStaticMarkup(<Confirm {...pending} okLabel={pending.label} onOk={() => undefined} />)
    expect(html).toContain(removedDirectory)
    expect(html).not.toContain('private-name')
    expect(html).toContain('type="checkbox"')
    expect(html).not.toContain('checked=""')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*><span>卸载 Claude Code/)
    await pending.work()
    expect(harness.uninstall.mock.calls).toEqual([['claude', { targetId }]])
    expect(harness.show.mock.calls).toEqual([[expect.stringContaining('卸载窗口'), 'neutral']])
  })

  it.each([
    { installed: false }, { detectionFailed: true }, { installDirectory: remainingDirectory },
    { path: 'D:\\Tools\\claude.exe' }, { version: '1.0.1' },
    { uninstall: { available: false, manualCommand: null, reason: null, external: false, targetId } },
    { uninstall: { available: true, manualCommand: null, reason: null, external: true, targetId: 'bad' } },
    { uninstall: { available: true, manualCommand: null, reason: null } },
    { uninstall: { available: true, manualCommand: null, reason: null, targetId, displayDirectory: removedDirectory } },
  ])('does not ask to remove an unknown or changed copy after a rescan: %o', async (patch) => {
    const harness = fixture(removed)
    harness.oldSnapshot(patch)
    expect(await harness.rescan()).toBeUndefined()
    expect(harness.read.mock.calls).toEqual([[true]])
    expect(harness.uninstall).not.toHaveBeenCalled()
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining('重新检测'), 'warn')
  })

  it('does not replace a newer confirmation with an older scan result', async () => {
    const harness = fixture(removed)
    harness.oldSnapshot()
    const pending = await harness.rescan((actions) => actions.requestRevert('claude', '1.0.0'))
    expect(pending.title).toBe('退回 v1.0.0？')
    expect(harness.uninstall).not.toHaveBeenCalled()
    expect(harness.show).not.toHaveBeenCalled()
  })

  it('stops on a failed scan or a change of account while locating an old copy', async () => {
    const failed = fixture(removed)
    failed.oldSnapshot()
    failed.read.mockRejectedValue(new Error('检测失败'))
    expect(await failed.rescan()).toBeUndefined()
    expect(failed.show).toHaveBeenCalledWith(expect.stringContaining('重新检测'), 'warn')
    expect(failed.uninstall).not.toHaveBeenCalled()
    const stale = fixture(removed)
    stale.oldSnapshot()
    const pending = stale.rescan(() => stale.accountEpoch.invalidate())
    expect(await pending).toBeUndefined()
    expect(stale.show).not.toHaveBeenCalled()
    expect(stale.uninstall).not.toHaveBeenCalled()
  })

  it('warns about an unknown remaining copy without retrying a completed removal', async () => {
    const harness = fixture({ ...removed, remainingUnknown: true })
    await harness.request().work()
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining(removedDirectory), 'warn')
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining('无需重复卸载'), 'warn')
    expect(harness.uninstall).toHaveBeenCalledTimes(1)
  })

  it('keeps both folders in the notice when refreshing the home page fails', async () => {
    const harness = fixture({ ...removed, remainingDirectory })
    harness.refresh.mockRejectedValue(new Error('检测失败'))
    await harness.request().work()
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining(removedDirectory), 'warn')
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining(remainingDirectory), 'warn')
  })

  it('does not claim success after handing the uninstall to another window', async () => {
    const harness = fixture({ outcome: 'delegated', previousVersion: '1.0.0' })
    await harness.request().work()
    expect(harness.show.mock.calls).toEqual([[expect.stringContaining('卸载窗口'), 'neutral']])
  })

  it('reports the retained copy even when old files still need manual cleanup', async () => {
    const harness = fixture({ ...removed, outcome: 'manual-required', remainingDirectory,
      error: '仍有文件未清理', manualHelp: { reason: '仍有文件未清理', manualCommand: null } })
    harness.refresh.mockRejectedValue(new Error('检测失败'))
    await harness.request().work()
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining(remainingDirectory), 'warn')
  })

  it.each([
    { outcome: 'manual-required', previousVersion: '1.0.0', error: '未能确认', manualHelp: { reason: '未能确认', manualCommand: null } },
    { outcome: 'delegated', previousVersion: '1.0.0' },
  ] as const)('does not offer a second removal after a refresh failure for $outcome', async (result) => {
    const harness = fixture(result)
    harness.refresh.mockRejectedValue(new Error('检测失败'))
    await expect(harness.request().work()).resolves.toBeUndefined()
    expect(harness.uninstall).toHaveBeenCalledTimes(1)
    expect(harness.show).not.toHaveBeenCalledWith(expect.anything(), 'ok')
  })

  it('keeps the desktop operation independent of the CLI selection', async () => {
    const harness = fixture({ outcome: 'uninstalled', previousVersion: '1.0.0' })
    const pending = harness.request('codexDesktop')
    expect(pending.requireAck).toBeFalsy()
    await pending.work()
    expect(harness.uninstall.mock.calls).toEqual([['codexDesktop']])
  })
})

describe('switching to a managed installation', () => {
  it('stops a switch when a forced rescan no longer finds the original native installation', async () => {
    const harness = fixture(removed)
    harness.oldSnapshot({ installSource: 'npm' })
    const { prompt, switching } = harness.rescanForSwitch()
    expect(harness.read.mock.calls).toEqual([[true]])
    expect(prompt).toBeNull()
    expect(await switching).toBe('skipped')
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining('重新检测'), 'warn')
    expect(harness.uninstall).not.toHaveBeenCalled()
    expect(harness.install).not.toHaveBeenCalled()
  })

  it('does not install a replacement when the confirmed installation has disappeared', async () => {
    const harness = fixture({ outcome: 'not-installed', previousVersion: null })
    const { prompt, switching } = harness.switchInstall()
    prompt.answer(true)
    expect(await switching).toBe('skipped')
    expect(harness.install).not.toHaveBeenCalled()
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining('重新检测'), 'warn')
  })

  it('names the original folder and asks before touching an external copy', async () => {
    const harness = fixture(removed)
    const { prompt, switching, props } = harness.switchInstall()
    prompt.answer(false)
    expect(await switching).toBe('declined')
    expect(harness.uninstall).not.toHaveBeenCalled()
    expect(renderToStaticMarkup(<>{props.body}</>)).toContain(removedDirectory)
    expect(props.requireAck).toBe(true)
  })

  it('passes the original target together with the reinstall flag', async () => {
    const harness = fixture(removed)
    const { prompt, switching } = harness.switchInstall()
    harness.capability.targetId = 'b'.repeat(64)
    prompt.answer(true)
    expect(await switching).toBe('installed')
    expect(harness.uninstall.mock.calls).toEqual([['claude', { reinstall: true, targetId }]])
    expect(harness.install).toHaveBeenCalledWith('claude', '2.0.0')
  })

  it('waits for the other window without claiming that installation or removal finished', async () => {
    const harness = fixture({ outcome: 'delegated', previousVersion: '1.0.0' })
    const { prompt, switching } = harness.switchInstall()
    prompt.answer(true)
    expect(await switching).toBe('skipped')
    expect(harness.show.mock.calls).toEqual([[expect.stringContaining('卸载窗口'), 'neutral']])
    expect(harness.install).not.toHaveBeenCalled()
  })

  it.each([{ remainingDirectory }, { remainingUnknown: true }])('stops before installing over another possible copy: %o', async (remaining) => {
    const harness = fixture({ ...removed, ...remaining })
    const { prompt, switching } = harness.switchInstall()
    prompt.answer(true)
    expect(await switching).toBe('skipped')
    expect(harness.install).not.toHaveBeenCalled()
    expect(harness.show).toHaveBeenCalledWith(expect.stringContaining(removedDirectory), 'warn')
    expect(harness.refresh).toHaveBeenCalledWith(true)
  })
})
