import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { createCliUninstallService, type CliUninstallServiceDependencies } from './cli-uninstall-service'
import * as managedPaths from './managed-cli-paths'
import * as nativeUninstall from './native-cli-uninstall'
import * as toolInstallation from './tool-installation'
import { createServiceContext } from './system-service-context'
import type { SystemServiceOptions } from './system-service'
import { setPageNamesUi } from './ui-page-names'
import { buildUnelevatedCommandScript, type UnelevatedCommandWindowRequest } from './windows-elevation'

// #1070 第 3 步把卸载那一段搬成了 createCliUninstallService。卸的全过程仍由 system-service 的测试经
// createSystemService 覆盖；这里钉住搬家新接上的那几处：传进来的读工具状态、装着的时候不让卸、
// 卸 Codex 后让型号名单那边重新找它、没记下残留时「一键清理」什么都不动，以及手机遥控还在用 Codex 时不卸。

const temporaryDirectories: string[] = []

afterEach(() => {
  setPageNamesUi('classic')
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createService(dependencies: Partial<CliUninstallServiceDependencies> = {}, options: SystemServiceOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-cli-uninstall-service-'))
  temporaryDirectories.push(root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const context = createServiceContext(store, {
    platform: 'linux',
    windowsExecutionMode: 'same-user',
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    findExecutable: async () => null,
    ...options,
  })
  const forgetCodexModelCatalogReaders = vi.fn()
  const service = createCliUninstallService(context, {
    inspectCliTool: async () => ({
      status: { installed: false, version: null, path: null, installDirectory: null },
      installation: null,
    }),
    invalidateCliUpdateCache: () => undefined,
    forgetCodexModelCatalogReaders,
    ...dependencies,
  })
  return { context, service, forgetCodexModelCatalogReaders }
}

describe('cli uninstall service', () => {
  it.runIf(process.platform === 'win32')('asks for receipt-checked PATH cleanup after removing a verified managed Grok installation', async () => {
    const directory = 'C:\\ProgramData\\XingMangAI\\Cli\\native\\grok'
    const commandPath = path.join(directory, 'grok.exe')
    const inspectCliTool = vi.fn()
      .mockResolvedValueOnce({
        status: {
          installed: true, version: '1.0.1', path: commandPath, installDirectory: directory,
          uninstall: { available: true, reason: null, manualCommand: null },
        },
        installation: { commandPath, installDirectory: directory, packageRoot: null, npmPrefix: null, source: 'native' },
      })
      .mockResolvedValueOnce({ status: { installed: false, version: null, path: null, installDirectory: null }, installation: null })
    const removeWindowsUserPath = vi.fn(async () => 'absent' as const)
    const { service } = createService({ inspectCliTool }, { platform: 'win32', windowsExecutionMode: 'trusted-only', removeWindowsUserPath })
    const roots = vi.spyOn(managedPaths, 'managedNativeProviderRoot').mockReturnValue(directory)
    const npm = vi.spyOn(toolInstallation, 'findNpmExecutable').mockResolvedValue(null)
    const uninstall = vi.spyOn(nativeUninstall, 'uninstallVerifiedNativeCliFiles').mockResolvedValue({
      directory, directoryRemoved: true, removedFiles: [commandPath], retainedQuarantineFiles: [],
    })
    try {
      await expect(service.uninstallCli('grok')).resolves.toMatchObject({ outcome: 'uninstalled' })
      expect(uninstall).toHaveBeenCalledWith(expect.objectContaining({ actualDirectory: directory, expectedDirectory: directory }))
      expect(removeWindowsUserPath).toHaveBeenCalledWith(directory)
    } finally {
      uninstall.mockRestore()
      npm.mockRestore()
      roots.mockRestore()
    }
  })

  it('answers not installed when the injected tool probe finds no copy', async () => {
    const inspectCliTool = vi.fn(async () => ({
      status: { installed: false, version: null, path: null, installDirectory: null },
      installation: null,
    }))
    const { service } = createService({ inspectCliTool })

    await expect(service.uninstallCli('claude')).resolves.toEqual({ outcome: 'not-installed', previousVersion: null })
    expect(inspectCliTool).toHaveBeenCalledWith('claude', null, null)
  })

  it('will not uninstall a tool that is being installed', async () => {
    const { context, service } = createService()
    context.installing.add('grok')

    await expect(service.uninstallCli('grok')).rejects.toThrow('Grok CLI 正在安装、更新或卸载中')
  })

  it('lets the model catalog look for Codex again once its uninstall settles', async () => {
    const { service, forgetCodexModelCatalogReaders } = createService()

    await service.uninstallCli('codex')
    await Promise.resolve()
    expect(forgetCodexModelCatalogReaders).toHaveBeenCalledTimes(1)
  })

  // #1407 P3-3：Windows 上手机遥控开着的那份 Codex 锁着包目录，正在干活时不卸、原句告诉客户，什么都没动。
  it('leaves Codex installed when the remote control is still using it', async () => {
    const busy = '遥控中的 Codex 正在处理任务，请待其完成后再卸载，或先在「遥控」页关闭遥控。'
    const releaseCodexRemote = vi.fn(async () => { throw new Error(busy) })
    const packageRoot = path.join(os.tmpdir(), 'npm', 'node_modules', '@openai', 'codex')
    const inspectCliTool = vi.fn(async () => ({
      status: { installed: true, version: '0.164.0', path: path.join(os.tmpdir(), 'npm', 'codex.cmd'), installDirectory: packageRoot },
      installation: { commandPath: path.join(os.tmpdir(), 'npm', 'codex.cmd'), installDirectory: packageRoot, packageRoot, npmPrefix: path.join(os.tmpdir(), 'npm'), source: 'npm' as const },
    }))
    const { context, service } = createService({ inspectCliTool }, { platform: 'win32', releaseCodexRemote })

    await expect(service.uninstallCli('codex')).rejects.toThrow(busy)
    expect(releaseCodexRemote).toHaveBeenCalledWith('uninstall')
    // 只查过一次装没装，没往下走到 npm 那一步。
    expect(inspectCliTool).toHaveBeenCalledTimes(1)
    expect(context.installing.has('codex')).toBe(false)
  })

  it('cleans nothing when the last uninstall left nothing on record', async () => {
    const { service } = createService()

    await expect(service.cleanUninstallLeftovers('claude')).resolves.toEqual({ remaining: 0 })
  })

  // Why this is safe across the elevation boundary (AGENTS.md I2/T4, I14):
  // When the manager runs elevated (`windowsExecutionMode === 'trusted-only'`), an npm CLI installed
  // outside the machine-protected managed prefix sits in a user-writable directory whose package
  // scripts must never execute under the Administrator token. Delegating the uninstall through
  // `explorer.exe` still spawns the initial `explorer.exe` broker child from the elevated process, so
  // `cli-uninstall-service` must pass `trustedCommandEnvironment` built against fixed
  // `WindowsMachinePaths` rather than leaving `launchUnelevatedCommandWindow` to inherit raw
  // `process.env` (which may carry `NODE_OPTIONS`, `.NET` startup/profiler hooks, or user-writable
  // `PATH` entries across the high-integrity child creation call).
  it('passes a trustedCommandEnvironment-sanitized env when delegating user-writable npm uninstall on elevated Windows', async () => {
    const machinePaths = {
      systemRoot: 'D:\\Windows',
      system32: 'D:\\Windows\\System32',
      programFiles: 'D:\\Program Files',
      programFilesX86: 'D:\\Program Files (x86)',
      programData: 'D:\\ProgramData',
    }
    const userNpmPrefix = 'D:\\Users\\alice\\AppData\\Roaming\\npm'
    const packageRoot = `${userNpmPrefix}\\node_modules\\@anthropic-ai\\claude-code`
    const inspectCliTool = vi.fn(async () => ({
      status: {
        installed: true,
        version: '2.1.300',
        path: `${userNpmPrefix}\\claude.cmd`,
        installDirectory: packageRoot,
      },
      installation: {
        commandPath: `${userNpmPrefix}\\claude.cmd`,
        installDirectory: packageRoot,
        packageRoot,
        npmPrefix: userNpmPrefix,
        source: 'npm' as const,
      },
    }))
    const delegatedRequests: UnelevatedCommandWindowRequest[] = []
    const { service } = createService(
      {
        inspectCliTool,
        launchUnelevatedWindow: async (request) => { delegatedRequests.push(request) },
        resolveMachinePaths: () => machinePaths,
        readProcessEnvironment: () => ({
          PATH: `${userNpmPrefix};D:\\Windows\\System32`,
          NODE_OPTIONS: '--require=D:\\Users\\alice\\hook.js',
          COR_ENABLE_PROFILING: '1',
          DOTNET_STARTUP_HOOKS: 'D:\\Users\\alice\\Hook.dll',
          PSModulePath: 'D:\\Users\\alice\\Documents\\PowerShell\\Modules',
          SAFE_FLAG: '1',
        }),
      },
      {
        platform: 'win32',
        windowsExecutionMode: 'trusted-only',
      },
    )

    await expect(service.uninstallCli('claude')).resolves.toEqual({
      outcome: 'delegated',
      previousVersion: '2.1.300',
    })
    expect(delegatedRequests).toHaveLength(1)
    const request = delegatedRequests[0]!
    expect(request.commandLine).toBe('npm.cmd uninstall -g @anthropic-ai/claude-code')
    expect(request.machinePaths).toEqual(machinePaths)
    expect(request.env?.SAFE_FLAG).toBe('1')
    expect(request.env?.NODE_OPTIONS).toBeUndefined()
    expect(request.env?.COR_ENABLE_PROFILING).toBeUndefined()
    expect(request.env?.DOTNET_STARTUP_HOOKS).toBeUndefined()
    expect(request.env?.PSModulePath).not.toContain('Users\\alice')
    expect(request.env?.SystemRoot).toBe('D:\\Windows')
    expect(request.env?.PATH).toContain('D:\\Windows\\System32')
    expect(request.env?.PATH).not.toContain('Users\\alice')
  })

  // 1.0 的「AI 智能体」页平时没有「重新检测」，在窗口里卸完也不会自己变：没卸成就再点一次「卸载」，那时会重新看一遍。
  it.each([
    ['classic', '卸载完成。现在可以关闭此窗口，返回星芒点击「重新检测」。', '卸载未完成（错误代码 {code}）。请关闭此窗口，返回星芒点击「重新检测」；如仍未卸载，请联系客服。'],
    ['1.0', '卸载完成。现在可以关闭此窗口，退出并重新打开星芒后，工具状态会更新。', '卸载未完成（错误代码 {code}）。请关闭此窗口，返回星芒再次点击「卸载」；如仍未卸载，请联系客服。'],
  ] as const)('says in the uninstall window what a customer of the %s interface can do next', async (ui, succeeded, failed) => {
    setPageNamesUi(ui)
    const installDirectory = 'D:\\npm\\node_modules\\@anthropic-ai\\claude-code'
    const requests: UnelevatedCommandWindowRequest[] = []
    const { service } = createService({
      inspectCliTool: async () => ({
        status: { installed: true, version: '2.1.300', path: 'D:\\npm\\claude.cmd', installDirectory },
        installation: { commandPath: 'D:\\npm\\claude.cmd', installDirectory, packageRoot: installDirectory, npmPrefix: 'D:\\npm', source: 'npm' as const },
      }),
      launchUnelevatedWindow: async (request) => { requests.push(request) },
      resolveMachinePaths: () => ({
        systemRoot: 'D:\\Windows', system32: 'D:\\Windows\\System32', programFiles: 'D:\\Program Files', programFilesX86: 'D:\\Program Files (x86)', programData: 'D:\\ProgramData',
      }),
      readProcessEnvironment: () => ({}),
    }, { platform: 'win32', windowsExecutionMode: 'trusted-only' })

    await expect(service.uninstallCli('claude')).resolves.toMatchObject({ outcome: 'delegated' })
    const { commandLine, text } = requests[0]!
    expect(text).toEqual({ title: '星芒：卸载 Claude Code', running: '正在卸载 Claude Code，请稍候，请勿关闭此窗口。', succeeded, failed })
    // 带命令符号的说明文字会被拒掉，窗口就打不开。
    expect(() => buildUnelevatedCommandScript(commandLine, text, 'D:\\Windows\\System32\\chcp.com')).not.toThrow()
  })
})
