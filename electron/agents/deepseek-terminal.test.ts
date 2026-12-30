import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { staleAccountMessage } from '../account-work-gate'
import * as commands from '../command-runner'
import type { LinuxTerminalLaunchPlan } from '../linux-terminal'
import type { launchMacosTerminal } from '../macos-platform'
import * as windows from '../windows-elevation'
import * as folders from '../workspace-access'
import { launchDeepSeekTerminal } from './deepseek-terminal'

afterEach(() => { vi.restoreAllMocks() })

function fixture(platform: NodeJS.Platform) {
  const win = platform === 'win32'
  const runtime = {
    version: '0.3.0-rc.4',
    nodeExecutable: win ? 'C:\\Program Files\\nodejs\\node.exe' : '/opt/node/bin/node',
    entrypoint: win ? "C:\\Tool's Folder\\dsh\\lib\\bin.js" : "/opt/Tool's Folder/dsh/lib/bin.js",
  }
  const options = {
    platform, windowsExecutionMode: 'same-user' as const,
    workspace: win ? "C:\\项目 & O'Brien [2]" : "/home/me/项目 & O'Brien [2]",
    isCurrent: vi.fn(() => true),
  }
  const deps = {
    env: {
      HOME: '/home/me', PATH: win ? 'C:\\tools' : '/usr/bin', DISPLAY: ':1',
      DEEPSEEK_API_KEY: 'private', XINGMANG_APPROVAL_BRIDGE_TOKEN: 'private',
      DSH_AGENTS_HOME: 'private', GEMINI_API_KEY: 'private', CODEX_HOME: 'private',
      NODE_OPTIONS: 'private', NODE_PATH: 'private', ELECTRON_RUN_AS_NODE: 'private',
    },
    launchWindowsTerminal: vi.fn<typeof windows.launchCliPowerShell>().mockResolvedValue(undefined),
    launchMacosTerminal: vi.fn<typeof launchMacosTerminal>().mockResolvedValue(undefined),
    launchLinuxTerminal: vi.fn(async (_plan: LinuxTerminalLaunchPlan) => undefined),
  }
  const check = vi.spyOn(folders, 'assertWorkspaceDirectory').mockImplementation(() => {})
  const trust = vi.spyOn(windows, 'assertTrustedElevatedCliCommand').mockImplementation(() => {})
  const trustedEnv = vi.spyOn(commands, 'trustedCommandEnvironment').mockReturnValue({ PATH: 'C:\\trusted' })
  const command = { executable: runtime.nodeExecutable, argv: ['--no-global-search-paths', runtime.entrypoint] }
  return { runtime, command, options, deps, check, trust, trustedEnv }
}

describe('DeepSeek original terminal', () => {
  it.each(['win32', 'darwin', 'linux'] as const)('opens the verified CLI without the hosted account on %s', async platform => {
    const { runtime, command, options, deps, check, trust, trustedEnv } = fixture(platform)
    await launchDeepSeekTerminal(runtime, options, deps)
    expect(check).toHaveBeenCalledWith(options.workspace, platform, expect.any(String))
    expect(trust).not.toHaveBeenCalled()
    expect(trustedEnv).not.toHaveBeenCalled()
    expect(deps.launchWindowsTerminal).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
    expect(deps.launchMacosTerminal).toHaveBeenCalledTimes(platform === 'darwin' ? 1 : 0)
    expect(deps.launchLinuxTerminal).toHaveBeenCalledTimes(platform === 'linux' ? 1 : 0)
    const plan = platform === 'win32' ? deps.launchWindowsTerminal.mock.calls[0][0]
      : platform === 'darwin' ? deps.launchMacosTerminal.mock.calls[0][0] : deps.launchLinuxTerminal.mock.calls[0][0]
    expect(plan).toMatchObject({ ...command, workspace: options.workspace })
    expect(plan.argv).toEqual(command.argv)
    expect(JSON.stringify(plan)).not.toContain('private')
    expect(deps.env.DEEPSEEK_API_KEY).toBe('private')
    if (platform !== 'darwin') expect(plan).toHaveProperty('title', 'DeepSeek Harness')
    if (platform === 'win32') expect(plan.env).toMatchObject({ PYTHONIOENCODING: 'utf-8', TERM: 'xterm-256color' })
    if (platform === 'linux') {
      expect(plan.env).toMatchObject({ DISPLAY: ':1', HOME: '/home/me' })
      options.isCurrent.mockReturnValue(false)
      expect(deps.launchLinuxTerminal.mock.calls[0][0].canLaunch?.()).toBe(false)
    }
  })

  it('checks both elevated paths and builds the terminal over the trusted environment', async () => {
    const { runtime, command, options, deps, trust, trustedEnv } = fixture('win32')
    const elevated = { ...options, windowsExecutionMode: 'trusted-only' as const }
    await launchDeepSeekTerminal(runtime, elevated, { ...deps, env: { ...deps.env, DSH_HOME: 'C:\\personal' } })
    expect(trust).toHaveBeenCalledWith(command, 'DeepSeek Harness')
    expect(trustedEnv).toHaveBeenCalledOnce()
    expect(trustedEnv.mock.calls[0][0]).not.toHaveProperty('DSH_HOME')
    const env = deps.launchWindowsTerminal.mock.calls[0][0].env
    expect(env).toMatchObject({ PATH: 'C:\\trusted', TERM: 'xterm-256color', PYTHONIOENCODING: 'utf-8' })
    expect(env).not.toHaveProperty('NODE_USE_SYSTEM_CA')
    trust.mockImplementation(() => { throw new Error('不可信') })
    await expect(launchDeepSeekTerminal(runtime, elevated, deps)).rejects.toThrow()
    expect(deps.launchWindowsTerminal).toHaveBeenCalledTimes(1)
  })

  it('preserves a custom original home without injecting hosted profiles or billing settings', async () => {
    const { runtime, options, deps } = fixture('win32')
    const env = { ...deps.env, DSH_HOME: 'C:\\personal', DEEPSEEK_BASE_URL: 'private', DSH_DISABLED_PLUGIN_IDS: 'private' }
    await launchDeepSeekTerminal(runtime, options, { ...deps, env })
    const request = deps.launchWindowsTerminal.mock.calls[0][0]
    expect(request.env?.DSH_HOME).toBe(env.DSH_HOME)
    expect(JSON.stringify(request)).not.toContain('private')
  })

  it('propagates the Mac terminal failure after handing off only a filtered environment', async () => {
    const { runtime, options, deps } = fixture('darwin')
    const failure = new Error('终端启动失败')
    const run = vi.spyOn(commands, 'runCommand').mockRejectedValue(failure)
    const spec = { executable: '/usr/bin/open', argv: ['-a', '/System/Applications/Utilities/Terminal.app', '/tmp/launch.zsh'] }
    deps.launchMacosTerminal.mockImplementation(async (plan, open) => {
      await open?.(spec, { cwd: plan.workspace })
    })
    await expect(launchDeepSeekTerminal(runtime, options, deps)).rejects.toBe(failure)
    expect(run).toHaveBeenCalledWith(spec, { cwd: options.workspace, env: expect.any(Object), trustedOnly: false })
    expect(JSON.stringify(run.mock.calls)).not.toContain('private')
  })

  it('stops before handing a prepared launcher to the Mac terminal after an account change', async () => {
    const { runtime, options, deps } = fixture('darwin')
    const run = vi.spyOn(commands, 'runCommand').mockRejectedValue(new Error('unexpected command'))
    deps.launchMacosTerminal.mockImplementation(async (_plan, open) => {
      options.isCurrent.mockReturnValue(false)
      await open?.({ executable: '/usr/bin/open', argv: [] }, {})
    })
    await expect(launchDeepSeekTerminal(runtime, options, deps)).rejects.toThrow(staleAccountMessage)
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses stale accounts, missing folders and unresolved paths before launch', async () => {
    const { runtime, options, deps, check } = fixture('win32')
    options.isCurrent.mockReturnValueOnce(false)
    await expect(launchDeepSeekTerminal(runtime, options, deps)).rejects.toThrow(staleAccountMessage)
    for (const workspace of ['relative', '\\relative', 'C:\\bad\0folder']) {
      await expect(launchDeepSeekTerminal(runtime, { ...options, workspace }, deps)).rejects.toThrow()
    }
    for (const bad of [{ nodeExecutable: 'node' }, { entrypoint: '--inspect' }, { entrypoint: 'C:\\bad\0file' }]) {
      await expect(launchDeepSeekTerminal({ ...runtime, ...bad }, options, deps)).rejects.toThrow()
    }
    check.mockImplementation(() => { throw new Error('工作文件夹不存在') })
    await expect(launchDeepSeekTerminal(runtime, options, deps)).rejects.toThrow('工作文件夹不存在')
    expect(deps.launchWindowsTerminal).not.toHaveBeenCalled()
  })

  it('keeps arbitrary host secrets out of the launch request', async () => {
    const { runtime, options, deps } = fixture('linux')
    await fc.assert(fc.asyncProperty(fc.uuid(), async marker => {
      const env = { ...deps.env, ['XINGMANG_' + marker]: marker, DeepSeek_Api_Key: marker, UNKNOWN_TOKEN: marker }
      await launchDeepSeekTerminal(runtime, options, { ...deps, env })
      expect(JSON.stringify(deps.launchLinuxTerminal.mock.lastCall)).not.toContain(marker)
    }))
  })
})
