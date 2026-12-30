import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import * as commands from './command-runner'
import { parseCliUninstallOptions } from './ipc/parsers/tools'
import { createCliUninstallService, type CliUninstallServiceDependencies } from './cli-uninstall-service'
import * as managedPaths from './managed-cli-paths'
import * as nativeUninstall from './native-cli-uninstall'
import * as toolInstallation from './tool-installation'
import { createSystemScanService } from './system-scan-service'
import { createServiceContext } from './system-service-context'
import type { SystemServiceOptions } from './system-service'
import { setPageNamesUi } from './ui-page-names'
import { buildUnelevatedCommandScript, type UnelevatedCommandWindowRequest } from './windows-elevation'

// #1070 第 3 步把卸载那一段搬成了 createCliUninstallService。卸的全过程仍由 system-service 的测试经
// createSystemService 覆盖；这里钉住搬家新接上的那几处：传进来的读工具状态、装着的时候不让卸、
// 卸 Codex 后让型号名单那边重新找它、没记下残留时「一键清理」什么都不动，以及手机遥控还在用 Codex 时不卸。

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  setPageNamesUi('classic')
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createContext(options: SystemServiceOptions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-cli-uninstall-service-'))
  temporaryDirectories.push(root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  return createServiceContext(store, {
    platform: 'linux',
    windowsExecutionMode: 'same-user',
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    findExecutable: async () => null,
    ...options,
  })
}

function createService(dependencies: Partial<CliUninstallServiceDependencies> = {}, options: SystemServiceOptions = {}) {
  const context = createContext(options)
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
  it('accepts only an opaque scan target, never a directory from the renderer', () => {
    const targetId = '3a'.repeat(32)
    expect(parseCliUninstallOptions({ targetId, reinstall: true })).toEqual({ targetId, reinstall: true })
    for (const invalid of [null, {}, 'a', 'b'.repeat(65), '/opt/bin', 'x'.repeat(64)]) {
      expect(() => parseCliUninstallOptions({ targetId: invalid })).toThrow('卸载参数')
    }
    expect(() => parseCliUninstallOptions({ targetId, npmPrefix: '/other' })).toThrow('卸载参数')
  })

  it.each(['other', 'blocked', 'unknown', 'same', 'changed', 'mismatched'] as const)('never follows a CLI uninstall to another copy: %s', async (after) => {
    vi.stubEnv('XDG_DATA_HOME', '/opt/fake-data')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-uninstall-copies-'))
    temporaryDirectories.push(root)
    function copy(folder: string, available = true) {
      const npmPrefix = path.join(root, folder)
      const packageRoot = path.join(npmPrefix, 'lib', 'node_modules', '@anthropic-ai', 'claude-code')
      const commandPath = path.join(npmPrefix, 'bin', 'claude')
      return {
        status: { installed: true, version: '1.2.3', path: commandPath, installDirectory: packageRoot,
          uninstall: { available, reason: available ? null : '另一份由客户管理', manualCommand: null } },
        installation: { commandPath, installDirectory: packageRoot, packageRoot, npmPrefix, source: 'npm' as const },
      }
    }
    const first = copy('工具 1')
    const second = copy('个人 2', after !== 'blocked')
    if (after === 'mismatched') {
      first.status.installDirectory = second.installation.packageRoot
      first.installation.installDirectory = second.installation.packageRoot
    }
    fs.mkdirSync(first.installation.packageRoot, { recursive: true })
    fs.mkdirSync(second.installation.packageRoot, { recursive: true })
    fs.writeFileSync(path.join(second.installation.packageRoot, 'example'), 'keep this copy')
    const inspectCliTool = vi.fn().mockResolvedValueOnce(first)
      .mockImplementationOnce(async () => {
        if (after === 'unknown') throw new Error('检测失败')
        return after === 'same' ? first : second
      })
      .mockResolvedValue({ status: { installed: false }, installation: null })
    const forget = vi.fn()
    const { service } = createService({ inspectCliTool, invalidateCliUpdateCache: forget })
    const npm = vi.spyOn(toolInstallation, 'findNpmExecutable').mockResolvedValue(path.join(root, 'fake-npm'))
    const run = vi.spyOn(commands, 'runCommand').mockImplementation(async (spec) => {
      if (spec.argv.includes(`--prefix=${first.installation.npmPrefix}`)) fs.rmdirSync(first.installation.packageRoot)
      return { executable: 'fake-npm', argv: [], exitCode: 0, signal: null, stdout: '', stderr: '', outputBytes: 0, durationMs: 1 }
    })
    try {
      if (after === 'mismatched') {
        await expect(service.uninstallCli('claude')).rejects.toThrow('卸载位置')
        expect(run).not.toHaveBeenCalled()
        return
      }
      if (after === 'changed') {
        await expect(service.uninstallCli('claude', { targetId: '0'.repeat(64) })).rejects.toThrow('重新确认')
        expect(run).not.toHaveBeenCalled()
        return
      }
      const removal = service.uninstallCli('claude')
      if (after === 'same') {
        await expect(removal).rejects.toThrow('卸载未完成')
      } else {
        await expect(removal).resolves.toMatchObject({
          outcome: 'uninstalled', removedDirectory: first.installation.packageRoot,
          ...(after === 'unknown' ? { remainingUnknown: true } : { remainingDirectory: second.installation.packageRoot }),
        })
        expect(forget).toHaveBeenCalledWith('claude')
      }
      expect(run).toHaveBeenCalledTimes(1)
      expect(run.mock.calls[0][0].argv).toContain(`--prefix=${first.installation.npmPrefix}`)
      expect(inspectCliTool).toHaveBeenCalledTimes(2)
      expect(fs.existsSync(first.installation.packageRoot)).toBe(false)
      expect(fs.readFileSync(path.join(second.installation.packageRoot, 'example'), 'utf8')).toBe('keep this copy')
    } finally {
      npm.mockRestore()
      run.mockRestore()
    }
  })

  it.runIf(process.platform === 'win32').each([
    'orphan', 'missing bin', 'missing platform package', 'unrelated package', 'independent', 'invalid exe', 'native',
  ] as const)(
    'checks the remaining Windows Codex program without running or removing its launcher: %s', async (other) => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-uninstall-codex-')))
      temporaryDirectories.push(root)
      const first = path.join(root, '甲')
      const second = path.join(root, '乙')
      const env = {
        USERPROFILE: path.join(root, 'home'), PATH: [first, second].join(path.delimiter),
        ...(other === 'unrelated package' ? { npm_config_prefix: path.join(root, '丙') } : {}),
      }
      function installFixture(prefix: string) {
        const packageRoot = path.join(prefix, 'node_modules', '@openai', 'codex')
        const program = path.join(packageRoot, 'bin', 'codex.js')
        fs.mkdirSync(path.dirname(program), { recursive: true })
        fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({
          name: '@openai/codex', version: '0.164.0', bin: { codex: 'bin/codex.js' },
          ...(prefix === second && other === 'missing platform package'
            ? { optionalDependencies: { '@openai/codex-win32-x64': '0.164.0' } } : {}),
        }))
        if (prefix === first || other !== 'missing bin') fs.writeFileSync(program, '#!/usr/bin/env node\n')
        return { packageRoot, program }
      }
      const removed = installFixture(first)
      const native = other === 'native' || other === 'invalid exe'
      const remaining = other === 'orphan' || native ? null : installFixture(env.npm_config_prefix ?? second)
      const firstEntry = path.join(first, 'codex.cmd')
      const secondEntry = path.join(second, native ? 'codex.exe' : 'codex.cmd')
      const launcher = native ? Buffer.alloc(512) : Buffer.from('@node "' + (env.npm_config_prefix ? removed : remaining ?? removed).program + '" %*\r\n')
      if (other === 'native') {
        launcher.write('MZ')
        launcher.writeUInt32LE(0x80, 0x3c)
        launcher.writeUInt32LE(0x00004550, 0x80)
        launcher.writeUInt16LE(0x8664, 0x84)
      }
      fs.mkdirSync(second, { recursive: true })
      fs.writeFileSync(firstEntry, '@node "' + removed.program + '" %*\r\n')
      fs.writeFileSync(secondEntry, launcher)

      // Use the real resolver and scan on a private PATH, never the developer's CLI or npm.
      const execute = vi.fn(async () => { throw new Error('the scan must not execute a second copy') })
      const context = createContext({
        platform: 'win32', readWindowsLivePath: async () => '', runCommand: execute,
        resolveCliInstallation: (provider, options) => toolInstallation.resolveCliInstallation(provider, { ...options, env }),
      })
      const scan = createSystemScanService(context, {
        providerEnvironment: () => env,
        inspectCodexDesktop: async () => { throw new Error('unexpected desktop probe') },
        inspectCodexDesktopUpdate: async () => { throw new Error('unexpected desktop probe') },
      })
      const service = createCliUninstallService(context, { ...scan, forgetCodexModelCatalogReaders: vi.fn() })
      const npm = vi.spyOn(toolInstallation, 'findNpmExecutable').mockResolvedValue(path.join(root, 'npm.cmd'))
      const run = vi.spyOn(commands, 'runCommand').mockImplementation(async (spec) => {
        expect(spec.argv).toContain('--prefix=' + first)
        fs.unlinkSync(firstEntry)
        fs.rmSync(removed.packageRoot, { recursive: true })
        return { executable: 'fake-npm', argv: [], exitCode: 0, signal: null, stdout: '', stderr: '', outputBytes: 0, durationMs: 1 }
      })
      try {
        const targetId = (await scan.inspectCliTool('codex')).status.uninstall?.targetId
        expect(targetId).toBeDefined()
        const result = await service.uninstallCli('codex', { targetId })
        expect(run).toHaveBeenCalledTimes(1)
        expect(execute).not.toHaveBeenCalled()
        expect(fs.existsSync(removed.packageRoot)).toBe(false)
        expect(fs.readFileSync(secondEntry)).toEqual(launcher)
        const retained = other === 'independent' ? remaining?.packageRoot : other === 'native' ? fs.realpathSync.native(second) : null
        expect(result).toEqual({
          outcome: 'uninstalled', previousVersion: '0.164.0', removedDirectory: removed.packageRoot,
          ...(retained ? { remainingDirectory: retained } : { remainingUnknown: true }),
        })
      } finally {
        run.mockRestore()
        npm.mockRestore()
      }
    },
  )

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
    expect(request.npmTarget).toEqual({ prefix: userNpmPrefix, packageRoot, packageName: '@anthropic-ai/claude-code' })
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

  // 1.0 回到星芒会自动检测，经典版仍保留「重新检测」。
  it.each([
    ['classic', '卸载完成。现在可以关闭此窗口，返回星芒点击「重新检测」。', '卸载未完成（错误代码 {code}）。请关闭此窗口，返回星芒点击「重新检测」；如仍未卸载，请联系客服。'],
    ['1.0', '卸载完成。现在可以关闭此窗口，返回星芒后会自动检查是否已卸载。', '卸载未完成（错误代码 {code}）。请关闭此窗口，返回星芒再次点击「卸载」；如仍未卸载，请联系客服。'],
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
    const { npmTarget, text } = requests[0]!
    expect(text).toEqual({ title: '星芒：卸载 Claude Code', running: '正在卸载 Claude Code，请稍候，请勿关闭此窗口。', succeeded, failed })
    // 带命令符号的说明文字会被拒掉，窗口就打不开。
    expect(() => buildUnelevatedCommandScript(npmTarget, text, 'D:\\Windows\\System32\\chcp.com')).not.toThrow()
  })
})
