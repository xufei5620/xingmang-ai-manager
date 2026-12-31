import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AntigravityManagedKey } from './account-cli-provisioner'
import type { AccountSourceTarget } from './account-source-switch'
import { staleAccountMessage, type QueuedAccountWork } from './account-work-gate'
import type { AntigravityDesktopChineseOptions, AntigravityDesktopChineseWatch } from './antigravity-desktop-cdp'
import { resolveBundledAntigravityChinesePackPath } from './antigravity-desktop-chinese'
import { antigravityGatewayVariableNames, assertCompleteAntigravityEnvironment, type AntigravityEnvironmentValues, type AntigravityGatewayEnvironment } from './antigravity-gateway'
import { antigravityConfigFilePath, antigravityConfigGatewayValues, buildAntigravityConfigBlocks, readAntigravityConfigFile, readAntigravityGatewayBackup, writeAntigravityConfigFile } from './antigravity-config-file'
import { ensureMacosAntigravityShellProfile, readMacosAntigravityEnvironment } from './antigravity-macos-environment'
import {
  antigravityCliLaunchQueueKey,
  antigravityDesktopLaunchQueueKey,
  antigravityDesktopMacCandidates,
  antigravityEnvironmentFingerprint,
  antigravityEnvironmentLine,
  antigravityLaunchFingerprint,
  AntigravityElevatedSessionError,
  antigravityInstallQueueKey,
  buildAntigravityDesktopWindowsProcessScript,
  buildAntigravityWindowsInstallProcessScript,
  createAntigravityService,
  isAntigravityEnvironmentCurrent,
  isAntigravitySupported,
  isPlainBundleExecutableName,
  parseAntigravityDesktopMacProcesses,
  parseAntigravityDesktopWindowsProcesses,
  planAntigravityFollow,
  withAntigravityEnvironment,
  withoutManagedAntigravityEnvironment,
  type AntigravityDetachedLaunchPlan,
  type AntigravityProgress,
  type AntigravityServiceDependencies,
} from './antigravity-service'
import { InstallationQueue, resolveInstallationQueueClaims } from './installation-queue'
import { CommandRunnerError, type CommandResult, type CommandSpec, type RunCommandOptions } from './command-runner'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from './powershell-constrained-language'
import type { WindowsCliLaunchRequest } from './windows-elevation'
import { buildMacosTerminalScript, type MacosTerminalLaunchPlan } from './macos-platform'

const gatewayBaseUrl = 'https://xm-direct.solov.cc'
const managedKey: AntigravityManagedKey = {
  key: 'sk-antigravity-test-0123456789',
  group: 'Gemini',
  models: ['gemini-4-argon', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-neon-max', 'gemini-4-carbon'],
}
const writtenEnvironment: AntigravityGatewayEnvironment = {
  AGY_LLM_GATEWAY_URL: gatewayBaseUrl,
  AGY_LLM_GATEWAY_API_KEY: managedKey.key,
  AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
  AGY_LLM_GATEWAY_MODELS: 'gemini-4-neon,gemini-4-carbon,gemini-4-hydrogen,gemini-pro-orchestrator',
}

const externalInUse = 'Antigravity 仍在使用外部配置，星芒未做改动。如需使用 Google 账号，请先移除该配置，再完全退出并重新打开 Antigravity。'

const windowsHome = 'C:\\Users\\yoyo'
const windowsLocalAppData = 'C:\\Users\\yoyo\\AppData\\Local'
const windowsCli = 'C:\\Users\\yoyo\\AppData\\Local\\agy\\bin\\agy.exe'
const windowsDesktop = 'C:\\Users\\yoyo\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe'
const windowsNetstat = 'C:\\Windows\\System32\\netstat.exe'
const windowsWorkspace = 'D:\\projects\\demo'
const macHome = '/Users/yoyo'
const macCli = '/Users/yoyo/.local/bin/agy'
const macBundle = '/Applications/Antigravity.app'
const macExecutable = '/Applications/Antigravity.app/Contents/MacOS/Antigravity'
const macWorkspace = '/Users/yoyo/projects/demo'

function commandResult(spec: CommandSpec, stdout = ''): CommandResult {
  return { executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null, stdout, stderr: '', outputBytes: stdout.length, durationMs: 1 }
}

function codesignRefusal(spec: CommandSpec, exitCode: number): CommandRunnerError {
  return new CommandRunnerError('codesign refused', {
    code: 'EXIT_NON_ZERO', executable: spec.executable, argv: [...spec.argv], exitCode, signal: null,
    stdout: '', stderr: 'test-requirement not satisfied', outputBytes: 0, maxOutputBytes: 1024, durationMs: 1,
  })
}

interface WindowsProcessEntry {
  path: string
  started: string
}

// 进程探测那段脚本列出的一项：启动时间是 FILETIME（1601 年起、100 纳秒一格）的十进制字符串。
function windowsProcess(executablePath: string, startedAtMs: number): WindowsProcessEntry {
  return { path: executablePath, started: String((startedAtMs + 11_644_473_600_000) * 10_000) }
}

interface Harness {
  service: ReturnType<typeof createAntigravityService>
  queueKeys: string[]
  settingsWrites: number
  /** What went into Antigravity's own config file. */
  writes: AntigravityGatewayEnvironment[]
  /** What an older version left that was taken away (Windows user environment, Mac gateway.sh). */
  legacyClears: AntigravityEnvironmentValues[]
  /** Times the Mac startup file block was asked for. */
  profiles: number
  commands: Array<{ spec: CommandSpec, options: RunCommandOptions }>
  launches: AntigravityDetachedLaunchPlan[]
  windowsTerminals: WindowsCliLaunchRequest[]
  macTerminals: MacosTerminalLaunchPlan[]
  logs: Array<{ level: string, event: string, message: string, detail?: Record<string, unknown> }>
  verifiedCli: string[]
  deps: AntigravityServiceDependencies
  setMacProcesses(value: string): void
}

interface HarnessOptions {
  platform?: NodeJS.Platform
  architecture?: NodeJS.Architecture
  executionMode?: 'same-user' | 'trusted-only'
  files?: string[]
  directories?: string[]
  /** What Antigravity's own config file holds. */
  stored?: AntigravityEnvironmentValues
  /** What an older version left in the Windows user environment or the Mac gateway.sh. */
  legacy?: AntigravityEnvironmentValues
  readFails?: boolean
  writeOutcome?: 'written' | 'unchanged'
  // 字符串是早就开着的那一份（启动时间是 1970 年）；要定启动时间的用 windowsProcess()。
  runningWindows?: Array<string | WindowsProcessEntry> | 'probe-fails'
  macProcesses?: string
  codesignExit?: number
  bundleExecutable?: string
  launchPid?: number
  /** Windows 上 netstat 列出来的表；缺省一行 TCP 都没有（看不懂）。 */
  netstat?: string
  overrides?: Partial<AntigravityServiceDependencies>
}

function harness(options: HarnessOptions = {}): Harness {
  const platform = options.platform ?? 'win32'
  const files = new Set(options.files ?? [])
  const directories = new Set(options.directories ?? [])
  const state: Omit<Harness, 'service' | 'deps' | 'setMacProcesses'> = {
    queueKeys: [], settingsWrites: 0, writes: [], legacyClears: [], profiles: 0, commands: [], launches: [], windowsTerminals: [], macTerminals: [], logs: [], verifiedCli: [],
  }
  let macProcesses = options.macProcesses ?? ''
  let legacy: AntigravityEnvironmentValues = options.legacy ?? {}
  function clearLegacy(): 'removed' | 'unchanged' {
    if (!Object.keys(legacy).length) return 'unchanged'
    state.legacyClears.push(legacy)
    legacy = {}
    return 'removed'
  }
  const deps: AntigravityServiceDependencies = {
    platform,
    architecture: options.architecture ?? 'arm64',
    env: platform === 'win32' ? { LOCALAPPDATA: windowsLocalAppData, PATH: 'C:\\Windows\\System32' } : { HOME: macHome, PATH: '/usr/bin:/bin' },
    userHome: platform === 'win32' ? windowsHome : macHome,
    executionMode: options.executionMode ?? 'same-user',
    enqueue: (key, task) => {
      state.queueKeys.push(key)
      return task()
    },
    serializeSettingsWrite: (operation) => {
      state.settingsWrites += 1
      return operation()
    },
    gatewayBaseUrl: () => gatewayBaseUrl,
    terminalEnvironment: (env) => ({ ...env, TERM: 'xterm-256color' }),
    fetch: vi.fn<typeof fetch>(),
    log: (level, event, message, detail) => { state.logs.push({ level, event, message, ...(detail ? { detail } : {}) }) },
    isPlainFile: (filePath) => files.has(filePath),
    isPlainDirectory: (directoryPath) => directories.has(directoryPath),
    assertWorkspace: () => undefined,
    readSettingsFile: async () => {
      if (options.readFails) throw new Error('无法读取 Antigravity 的设置')
      return options.stored ?? {}
    },
    readSettingsBlocks: async () => options.stored?.AGY_LLM_GATEWAY_URL ? { gateway: { url: options.stored.AGY_LLM_GATEWAY_URL } } : {},
    writeSettingsFile: async (environment) => {
      state.writes.push(environment)
      return options.writeOutcome ?? 'written'
    },
    clearSettingsFile: async (_fileOptions, isManaged) => isManaged(options.stored ?? {}) ? 'removed' : 'unchanged',
    hasWindowsEnvironment: async () => Boolean(legacy.AGY_LLM_GATEWAY_URL),
    readWindowsEnvironment: async () => legacy,
    readMacosEnvironment: async () => legacy,
    clearWindowsEnvironment: async () => clearLegacy(),
    clearMacosEnvironment: async () => clearLegacy(),
    announceWindowsEnvironment: async () => undefined,
    ensureMacosShellProfile: async () => {
      state.profiles += 1
      return 'present'
    },
    installCli: vi.fn(async (install) => {
      install.onProgress?.({ transferred: 5, total: 10, percent: 50 })
      return { version: '1.5.15', executablePath: platform === 'win32' ? windowsCli : macCli, source: 'bucket' as const }
    }),
    installDesktopWindows: vi.fn(async (install) => {
      install.onProgress?.({ phase: 'verifying', percent: 100 })
      return { version: '2.34.0', executablePath: windowsDesktop }
    }),
    installDesktopMac: vi.fn(async (install) => {
      install.onProgress?.({ phase: 'checking', message: '正在核对', percent: null })
      return { version: '2.34.0', path: macBundle }
    }),
    verifyWindowsCli: async (executablePath) => { state.verifiedCli.push(executablePath) },
    verifyMacosCli: async (executablePath) => { state.verifiedCli.push(executablePath) },
    launchWindowsTerminal: async (request) => { state.windowsTerminals.push(request) },
    launchMacosTerminal: async (plan) => { state.macTerminals.push(plan) },
    launchProcess: async (plan) => {
      state.launches.push(plan)
      return options.launchPid ?? 4242
    },
    resolveNetstatExecutable: () => windowsNetstat,
    resolvePowerShellExecutable: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    runCommand: async (spec, runOptions = {}) => {
      state.commands.push({ spec, options: runOptions })
      if (spec.executable.endsWith('powershell.exe')) {
        if (options.runningWindows === 'probe-fails') throw new Error('PowerShell 超时')
        const listed = (options.runningWindows ?? []).map((entry) => typeof entry === 'string' ? windowsProcess(entry, 0) : entry)
        // 新装前的脚本只枚举同名进程的 PID。桌面接入的脚本才返回路径和启动时间。
        const script = Buffer.from(spec.argv.at(-1)!, 'base64').toString('utf16le')
        for (const target of ['cli', 'desktop'] as const) {
          if (script !== buildAntigravityWindowsInstallProcessScript(target)) continue
          const name = target === 'cli' ? 'agy.exe' : 'antigravity.exe'
          const pids = listed.filter(entry => entry.path.split(/[\\/]/).at(-1)?.toLowerCase() === name).map((_, i) => i + 1)
          return commandResult(spec, JSON.stringify(pids))
        }
        return commandResult(spec, JSON.stringify(listed))
      }
      if (spec.executable === '/usr/bin/codesign') {
        if (options.codesignExit) throw codesignRefusal(spec, options.codesignExit)
        return commandResult(spec)
      }
      if (spec.executable === '/usr/bin/plutil') return commandResult(spec, `${options.bundleExecutable ?? 'Antigravity'}\n`)
      if (spec.executable === '/bin/ps') return commandResult(spec, macProcesses)
      if (spec.executable === windowsNetstat) return commandResult(spec, options.netstat ?? '')
      return commandResult(spec)
    },
    ...options.overrides,
  }
  const service = createAntigravityService(deps)
  return Object.assign(state, { service, deps, setMacProcesses: (value: string) => { macProcesses = value } })
}

function resolveKey(): Promise<AntigravityManagedKey> {
  return Promise.resolve(managedKey)
}

describe('antigravity-service pure helpers', () => {
  it('names install entries so the quit guard counts them as installs', () => {
    expect(antigravityInstallQueueKey('cli')).toBe('antigravity:install:cli')
    expect(antigravityInstallQueueKey('desktop')).toBe('antigravity:install:desktop')
    expect(antigravityInstallQueueKey('cli').startsWith('cli:launch:')).toBe(false)
    expect(antigravityDesktopLaunchQueueKey.startsWith('cli:launch:')).toBe(false)
  })

  it('merges two CLI opens of the same folder and keeps the launch prefix', () => {
    expect(antigravityCliLaunchQueueKey('D:\\Projects\\Demo\\', 'win32')).toBe(antigravityCliLaunchQueueKey('d:\\projects\\demo', 'win32'))
    expect(antigravityCliLaunchQueueKey('/Users/yoyo/a/../b', 'darwin')).toBe('cli:launch:antigravity:/Users/yoyo/b')
    expect(antigravityCliLaunchQueueKey('/Users/yoyo/A', 'darwin')).not.toBe(antigravityCliLaunchQueueKey('/Users/yoyo/a', 'darwin'))
  })

  it('supports Windows and macOS on x64 and arm64 only', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      for (const architecture of ['x64', 'arm64'] as const) expect(isAntigravitySupported(platform, architecture)).toBe(true)
      expect(isAntigravitySupported(platform, 'ia32')).toBe(false)
    }
    expect(isAntigravitySupported('linux', 'x64')).toBe(false)
    expect(isAntigravitySupported('linux', 'arm64')).toBe(false)
  })

  it('counts settings as current only when all four point at this line with genai', () => {
    expect(isAntigravityEnvironmentCurrent(writtenEnvironment, gatewayBaseUrl)).toBe(true)
    expect(isAntigravityEnvironmentCurrent(writtenEnvironment, 'https://xm.solov.cc')).toBe(false)
    expect(isAntigravityEnvironmentCurrent({ ...writtenEnvironment, AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai' }, gatewayBaseUrl)).toBe(false)
    expect(isAntigravityEnvironmentCurrent({ ...writtenEnvironment, AGY_LLM_GATEWAY_MODELS: ' ' }, gatewayBaseUrl)).toBe(false)
    const { AGY_LLM_GATEWAY_API_KEY: _key, ...withoutKey } = writtenEnvironment
    expect(isAntigravityEnvironmentCurrent(withoutKey, gatewayBaseUrl)).toBe(false)
    expect(isAntigravityEnvironmentCurrent(writtenEnvironment, 'https://xm-direct.solov.cc.evil.com')).toBe(false)
    expect(isAntigravityEnvironmentCurrent({}, gatewayBaseUrl)).toBe(false)
  })

  it('also wants the key to be one the current account cached, when it is told which those are', () => {
    // 同一个站换了账号：地址一样，密钥是上一个账号的。
    expect(isAntigravityEnvironmentCurrent(writtenEnvironment, gatewayBaseUrl, [managedKey.key])).toBe(true)
    expect(isAntigravityEnvironmentCurrent(writtenEnvironment, gatewayBaseUrl, ['sk-another-account-0123456789'])).toBe(false)
    expect(isAntigravityEnvironmentCurrent(writtenEnvironment, gatewayBaseUrl, [])).toBe(false)
    expect(isAntigravityEnvironmentCurrent(writtenEnvironment, gatewayBaseUrl, undefined)).toBe(true)
    expect(isAntigravityEnvironmentCurrent(writtenEnvironment, 'https://xm.solov.cc', [managedKey.key])).toBe(false)
  })

  it('recognizes settings written for a relay line, and nothing else', () => {
    expect(antigravityEnvironmentLine(writtenEnvironment)).toEqual({ site: 'solov', line: 'direct' })
    expect(antigravityEnvironmentLine({ ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' })).toEqual({ site: 'solov', line: 'primary' })
    expect(antigravityEnvironmentLine({ ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://api.solov.cc' })).toEqual({ site: 'solov-api', line: 'primary' })
    for (const url of ['https://gateway.example.com', 'https://xm-direct.solov.cc.evil.com', 'http://localhost:8080', '']) {
      expect(antigravityEnvironmentLine({ ...writtenEnvironment, AGY_LLM_GATEWAY_URL: url })).toBeNull()
    }
    expect(antigravityEnvironmentLine({ ...writtenEnvironment, AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai' })).toBeNull()
    const { AGY_LLM_GATEWAY_MODELS: _models, ...withoutMenu } = writtenEnvironment
    expect(antigravityEnvironmentLine(withoutMenu)).toBeNull()
    expect(antigravityEnvironmentLine({})).toBeNull()
  })

  it('replaces gateway variables whatever their case and keeps everything else', () => {
    const merged = withAntigravityEnvironment({
      agy_llm_gateway_url: 'https://old.example', Agy_Llm_Gateway_Api_Key: 'old', AGY_LLM_GATEWAY_HEADERS: 'x-a: 1', PATH: 'C:\\bin',
    }, writtenEnvironment)
    expect(merged).toEqual({ ...writtenEnvironment, AGY_LLM_GATEWAY_HEADERS: 'x-a: 1', PATH: 'C:\\bin' })
  })

  it('fingerprints the written settings and changes with any value', () => {
    const base = antigravityEnvironmentFingerprint(writtenEnvironment)
    expect(antigravityEnvironmentFingerprint({ ...writtenEnvironment })).toBe(base)
    expect(base).not.toContain(managedKey.key)
    for (const name of Object.keys(writtenEnvironment) as Array<keyof AntigravityGatewayEnvironment>) {
      expect(antigravityEnvironmentFingerprint({ ...writtenEnvironment, [name]: `${writtenEnvironment[name]}x` })).not.toBe(base)
    }
  })

  it('looks for the app in /Applications first, then ~/Applications', () => {
    expect(antigravityDesktopMacCandidates(macHome)).toEqual([macBundle, '/Users/yoyo/Applications/Antigravity.app'])
  })

  it.each([['cli', 'agy'], ['desktop', 'Antigravity']] as const)('checks every Windows %s process by name before installing, even without a path', (target, name) => {
    const script = buildAntigravityWindowsInstallProcessScript(target)
    const lines = script.split('\n')
    expect(lines[0]).toBe(powerShellUtf8OutputStatement)
    expect(lines[1]).toMatch(/^Import-Module -Name 'Microsoft\.PowerShell\.Utility', 'Microsoft\.PowerShell\.Management'/)
    expect(lines[2]).toBe("$ErrorActionPreference = 'Stop'")
    expect(lines[3]).toContain(`Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -eq '${name}' }`)
    expect(script.endsWith(buildPowerShellJsonOutputStatements('ConvertTo-Json -InputObject @($found) -Compress').join('\n'))).toBe(true)
    expect(script).not.toMatch(/\$_.Path|pscustomobject|Add-Type|\[Environment\]::/i)
  })

  it('lists running Windows apps in a way constrained language mode and a narrowed module path still run', () => {
    const script = buildAntigravityDesktopWindowsProcessScript()
    const lines = script.split('\n')
    const imports = lines.findIndex((line) => line.startsWith('Import-Module'))
    const stop = lines.findIndex((line) => line.includes('$ErrorActionPreference'))
    const listing = lines.findIndex((line) => line.includes('Get-Process'))
    // The UTF-8 line is refused in ConstrainedLanguage, so it runs only in FullLanguage.
    expect(lines[0]).toBe(powerShellUtf8OutputStatement)
    // Get-Process lives in Management; under trustedCommandEnvironment autoloading it costs seconds.
    expect(lines[imports]).toMatch(/^Import-Module -Name 'Microsoft\.PowerShell\.Utility', 'Microsoft\.PowerShell\.Management'/)
    expect(imports).toBeLessThan(listing)
    expect(stop).toBeLessThan(listing)
    // A Chinese user name in the path stays readable where the output is left in the console code page.
    expect(script.endsWith(buildPowerShellJsonOutputStatements('ConvertTo-Json -InputObject @($found) -Compress').join('\n'))).toBe(true)
    expect(script).not.toMatch(/pscustomobject|Add-Type|\[Environment\]::/i)
    const escaped = JSON.stringify([windowsProcess('C:\\Users\\\u5f20\u4e09\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe', 1_700_000_000_000)]).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
    expect(parseAntigravityDesktopWindowsProcesses(escaped, 'C:\\Users\\张三\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe')).toEqual([1_700_000_000_000])
    // Each entry is a hashtable and the start time comes from DateTime's own method: both run in ConstrainedLanguage.
    expect(script).toContain('[string]$_.StartTime.ToFileTimeUtc()')
    expect(script).toContain('@{ path = $path; started = $started }')
  })

  it('reads the running Windows app paths case-insensitively, with when each process started', () => {
    expect(buildAntigravityDesktopWindowsProcessScript()).toContain('Get-Process -Name Antigravity')
    expect(parseAntigravityDesktopWindowsProcesses(JSON.stringify([windowsProcess(windowsDesktop.toUpperCase(), 1_764_000_000_000)]), windowsDesktop)).toEqual([1_764_000_000_000])
    expect(parseAntigravityDesktopWindowsProcesses('[]', windowsDesktop)).toEqual([])
    expect(parseAntigravityDesktopWindowsProcesses('', windowsDesktop)).toEqual([])
    expect(parseAntigravityDesktopWindowsProcesses(JSON.stringify([windowsProcess('D:\\Other\\Antigravity.exe', 1)]), windowsDesktop)).toEqual([])
    expect(parseAntigravityDesktopWindowsProcesses('not json', windowsDesktop)).toBeNull()
    expect(parseAntigravityDesktopWindowsProcesses('{"a":1}', windowsDesktop)).toBeNull()
  })

  it('keeps a running Windows process whose start time it cannot read, so the caller counts it as older', () => {
    const listed = [{ path: windowsDesktop, started: '' }, { path: windowsDesktop }, { path: windowsDesktop, started: '-5' }, { path: windowsDesktop, started: 133 }]
    expect(parseAntigravityDesktopWindowsProcesses(JSON.stringify(listed), windowsDesktop)).toEqual([null, null, null, null])
    // Bare strings (a probe from before start times were listed) and other shapes are not this app.
    expect(parseAntigravityDesktopWindowsProcesses(JSON.stringify([windowsDesktop, null, 7]), windowsDesktop)).toEqual([])
  })

  it('takes only main processes of this bundle on macOS', () => {
    const stdout = [
      `  101 ${macExecutable}`,
      `  102 ${macBundle}/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper`,
      '  103 /Users/yoyo/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      'garbage',
    ].join('\n')
    expect(parseAntigravityDesktopMacProcesses(stdout, macBundle)).toEqual([101])
  })

  it('accepts only a plain file name as the bundle executable', () => {
    expect(isPlainBundleExecutableName('Antigravity')).toBe(true)
    expect(isPlainBundleExecutableName('Antigravity Hub')).toBe(true)
    for (const name of ['', '.', '..', '../x', 'a/b', '-x', 'a\0b', 'x'.repeat(200)]) expect(isPlainBundleExecutableName(name)).toBe(false)
  })
})

describe('createAntigravityService inspect', () => {
  it('reports an unsupported computer without touching anything', async () => {
    const read = vi.fn()
    const { service } = harness({ platform: 'linux', architecture: 'x64', overrides: { readSettingsFile: read, readWindowsEnvironment: read, readMacosEnvironment: read, hasWindowsEnvironment: read } })
    await expect(service.inspect()).resolves.toEqual({ supported: false, cliInstalled: false, desktopInstalled: false, configured: false })
    expect(read).not.toHaveBeenCalled()
  })

  it('inspects the installed workbench targets without migrating old settings or signing a key', async () => {
    const hasWindowsEnvironment = vi.fn(async () => true)
    const h = harness({
      files: [windowsCli, windowsDesktop],
      stored: writtenEnvironment,
      legacy: writtenEnvironment,
      overrides: {
        hasWindowsEnvironment,
        accountOwner: () => 'solov:7',
        cachedAccountKeys: async () => [managedKey.key],
      },
    })
    const current = { installation: 'installed', configuration: 'xingmang', officialCredentials: 'unknown' }
    await expect(h.service.inspectForWorkbench()).resolves.toEqual({ cli: current, desktop: current })
    expect(hasWindowsEnvironment).not.toHaveBeenCalled()
    expect(h.legacyClears).toEqual([])
    expect(h.writes).toEqual([])
    expect(h.queueKeys).toEqual([])
    expect(h.commands).toEqual([])
    expect(h.deps.fetch).not.toHaveBeenCalled()
  })

  it('never interprets a matching URL or a missing key cache as an account match', async () => {
    for (const keys of [undefined, async () => [], async () => ['another-account']]) {
      const h = harness({
        files: [windowsCli], stored: writtenEnvironment,
        overrides: { accountOwner: () => 'solov:7', cachedAccountKeys: keys },
      })
      const status = await h.service.inspectForWorkbench()
      expect(status.cli).toEqual({ installation: 'installed', configuration: 'unknown', officialCredentials: 'unknown' })
      expect(status.desktop.installation).toBe('not-detected')
    }
  })

  it('reuses only a matching owner’s key for the access list without decrypting again', async () => {
    const owner = JSON.stringify(['solov', 7])
    const cachedAccountKeys = vi.fn(async () => [managedKey.key])
    const h = harness({ files: [windowsCli], stored: writtenEnvironment, overrides: { accountOwner: () => owner, cachedAccountKeys } })
    const inspect = async (candidate: string, key = managedKey.key) => (
      await h.service.inspectForWorkbench({ cachedAccountKey: { owner: candidate, key } })
    ).cli.configuration
    await expect(inspect(owner)).resolves.toBe('xingmang')
    await expect(inspect(JSON.stringify(['solov-api', 7]))).resolves.toBe('unknown')
    await expect(inspect(JSON.stringify(['solov', 8]))).resolves.toBe('unknown')
    await expect(inspect(owner, 'wrong')).resolves.toBe('unknown')
    expect(cachedAccountKeys).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
    expect(h.deps.fetch).not.toHaveBeenCalled()
  })

  it('reads settings for a PATH-only agy without giving an absent desktop an account source', async () => {
    const readSettingsFile = vi.fn(async () => writtenEnvironment)
    const h = harness({ overrides: {
      readSettingsFile, accountOwner: () => 'solov:7', cachedAccountKeys: async () => [managedKey.key],
    } })
    const absent = { installation: 'not-detected', configuration: 'unknown', officialCredentials: 'unknown' }
    await expect(h.service.inspectForWorkbench()).resolves.toEqual({ cli: absent, desktop: absent })
    expect(readSettingsFile).not.toHaveBeenCalled()
    await expect(h.service.inspectForWorkbench({ cliOnPath: true })).resolves.toEqual({
      cli: { installation: 'installed', configuration: 'xingmang', officialCredentials: 'unknown' },
      desktop: absent,
    })
    expect(readSettingsFile).toHaveBeenCalledOnce()
    expect(h.writes).toEqual([])
    expect(h.legacyClears).toEqual([])
    expect(h.deps.fetch).not.toHaveBeenCalled()
  })

  it('reports configuration only on the installed Antigravity surface', async () => {
    for (const file of [windowsCli, windowsDesktop]) {
      const h = harness({ files: [file], overrides: { accountSource: () => 'official' } })
      const { cli, desktop } = await h.service.inspectForWorkbench()
      expect(cli.configuration).toBe(file === windowsCli ? 'official' : 'unknown')
      expect(desktop.configuration).toBe(file === windowsDesktop ? 'official' : 'unknown')
    }
  })

  it('separates official selection, external settings, read errors and permission failures', async () => {
    const official = harness({ files: [windowsDesktop], overrides: { accountSource: () => 'official' } })
    expect((await official.service.inspectForWorkbench()).desktop).toEqual({
      installation: 'installed', configuration: 'official', officialCredentials: 'unknown',
    })
    const other = harness({ files: [windowsCli], stored: { AGY_LLM_GATEWAY_URL: 'https://example.net' } })
    expect((await other.service.inspectForWorkbench()).cli.configuration).toBe('custom')
    const failure = harness({
      readFails: true,
      overrides: { isPlainFile(file) {
        if (file === windowsDesktop) throw new Error('refused')
        return file === windowsCli
      } },
    })
    const result = await failure.service.inspectForWorkbench()
    expect(result.desktop.installation).toBe('failed')
    expect(result.cli).toEqual({ installation: 'installed', configuration: 'unknown', officialCredentials: 'unknown' })
  })

  it('does not inspect user settings in unsupported or elevated sessions', async () => {
    const readSettingsFile = vi.fn(async () => ({}))
    const linux = harness({ platform: 'linux', overrides: { readSettingsFile } })
    const elevated = harness({ executionMode: 'trusted-only', files: [windowsDesktop], overrides: { readSettingsFile } })
    expect((await linux.service.inspectForWorkbench()).cli.installation).toBe('unsupported')
    expect((await elevated.service.inspectForWorkbench()).desktop.installation).toBe('failed')
    expect((await linux.service.inspectForWorkbench({ cliOnPath: true })).cli.installation).toBe('unsupported')
    expect((await elevated.service.inspectForWorkbench({ cliOnPath: true })).cli.installation).toBe('failed')
    expect(readSettingsFile).not.toHaveBeenCalled()
  })

  it('requires a verified Mac app bundle even if the Antigravity directory exists', async () => {
    const failed = harness({
      platform: 'darwin', directories: [macBundle], files: [macExecutable],
      overrides: { runCommand: async () => { throw new Error('cannot verify') } },
    })
    expect((await failed.service.inspectForWorkbench()).desktop.installation).toBe('failed')
    const verified = harness({ platform: 'darwin', directories: [macBundle], files: [macExecutable] })
    expect((await verified.service.inspectForWorkbench()).desktop.installation).toBe('installed')
    expect(verified.commands.map(({ spec }) => spec.executable)).toEqual(['/usr/bin/codesign', '/usr/bin/plutil'])
    expect(verified.launches).toEqual([])
  })

  it('finds both Windows installs and current settings', async () => {
    const { service } = harness({ files: [windowsCli, windowsDesktop], stored: writtenEnvironment })
    await expect(service.inspect()).resolves.toEqual({ supported: true, cliInstalled: true, desktopInstalled: true, configured: true })
  })

  it('treats unreadable settings as not configured and logs why', async () => {
    const { service, logs } = harness({ files: [windowsCli], readFails: true })
    await expect(service.inspect()).resolves.toEqual({ supported: true, cliInstalled: true, desktopInstalled: false, configured: false })
    expect(logs.map((entry) => entry.event)).toContain('antigravity.settings.read-failed')
  })

  it('finds the Mac app in ~/Applications and settings for another line as stale', async () => {
    const { service } = harness({
      platform: 'darwin', directories: ['/Users/yoyo/Applications/Antigravity.app'], stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' },
    })
    await expect(service.inspect()).resolves.toEqual({ supported: true, cliInstalled: false, desktopInstalled: true, configured: false })
  })
})

describe('createAntigravityService workbench download cancellation', () => {
  it.each([
    ['win32', 'cli'], ['darwin', 'cli'], ['win32', 'desktop'], ['darwin', 'desktop'],
  ] as const)('combines the request and shutdown signals and rechecks eligibility on %s %s', async (platform, target) => {
    const request = new AbortController()
    const stopped = new Error('窗口已关闭')
    const gate = vi.fn(async () => undefined)
    async function attempt({ signal, beforeDownload }: { signal?: AbortSignal, beforeDownload?: () => Promise<void> }): Promise<never> {
      const prior = gate.mock.calls.length
      await beforeDownload!()
      expect(gate.mock.calls.length).toBeGreaterThan(prior)
      expect(signal?.aborted).toBe(false)
      request.abort(stopped)
      signal?.throwIfAborted()
      throw new Error('the download was not cancelled')
    }
    const h = harness({
      platform, macProcesses: '1 /sbin/launchd\n',
      overrides: { installCli: attempt, installDesktopWindows: attempt, installDesktopMac: attempt },
    })
    await expect(h.service.installForWorkbench(target, gate, undefined, vi.fn(), request.signal)).rejects.toBe(stopped)
    expect(h.settingsWrites).toBe(0)
    expect(h.profiles).toBe(0)
  })

  it('uses the light download check for individual requests and retains full checks before placement', async () => {
    const checkInstall = vi.fn()
    const checkDownload = vi.fn()
    const stopped = new Error('停止测试')
    const h = harness({ overrides: {
      installCli: async ({ beforeDownload, beforeNewInstall }) => {
        expect(checkInstall).toHaveBeenCalledTimes(2)
        await beforeDownload!()
        expect(checkDownload).toHaveBeenCalledOnce()
        expect(checkInstall).toHaveBeenCalledTimes(2)
        await beforeNewInstall!()
        expect(checkInstall).toHaveBeenCalledTimes(4)
        throw stopped
      },
    } })
    await expect(h.service.installForWorkbench('cli', checkInstall, undefined, vi.fn(), undefined, checkDownload)).rejects.toBe(stopped)
  })

  it('releases a cancelled request without waiting for a stalled eligibility check', async () => {
    const request = new AbortController()
    const stopped = new Error('窗口已关闭')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const h = harness()
    const pending = h.service.installForWorkbench('desktop', () => gate, undefined, undefined, request.signal)
    request.abort(stopped)
    const result = await Promise.race([pending.catch(error => error), new Promise(resolve => setImmediate(resolve))])
    release()
    expect(result).toBe(stopped)
    expect(h.commands).toEqual([])
    expect(h.deps.installDesktopWindows).not.toHaveBeenCalled()
  })

  it('propagates workbench cancellation to the Mac desktop unpacker', async () => {
    const request = new AbortController()
    const stopped = new Error('窗口已关闭')
    const h = harness({
      platform: 'darwin', macProcesses: '1 /sbin/launchd\n',
      overrides: {
        installDesktopMac: async ({ runProcess }) => {
          await runProcess({ executable: '/usr/bin/tar', argv: [], timeoutMs: 1000 })
          throw new Error('the unpacker did not stop')
        },
        runCommand: async (spec, options) => {
          if (spec.executable === '/usr/bin/tar') {
            request.abort(stopped)
            options?.signal?.throwIfAborted()
          }
          return commandResult(spec, '1 /sbin/launchd\n')
        },
      },
    })
    await expect(h.service.installForWorkbench('desktop', vi.fn(), undefined, vi.fn(), request.signal)).rejects.toBe(stopped)
  })

  it('removes a cancelled request while queued and never reuses its signal for a different request', async () => {
    const request = new AbortController()
    const stopped = new Error('登录状态已变化')
    const gate = vi.fn()
    const h = harness({ overrides: {
      enqueue: (_key, _task, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
      }),
    } })
    const first = h.service.installForWorkbench('cli', gate, undefined, undefined, request.signal)
    const other = h.service.installForWorkbench('cli', gate, undefined, undefined, new AbortController().signal)
    request.abort(stopped)
    h.service.dispose()
    await expect(Promise.allSettled([first, other])).resolves.toMatchObject([
      { status: 'rejected', reason: stopped },
      { status: 'rejected', reason: new Error('Antigravity 正在安装，请稍后重新检测') },
    ])
    expect(gate).not.toHaveBeenCalled()
  })
})

describe('createAntigravityService workbench install', () => {
  it('waits for the Mac agy profile only after a new install, without opening or configuring it', async () => {
    let installed = false
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const profile = vi.fn(async () => { await held; return 'added' as const })
    const h = harness({
      platform: 'darwin', macProcesses: '1 /sbin/launchd\n',
      overrides: {
        isPlainFile: (file) => installed && file === macCli,
        installCli: async () => {
          installed = true
          return { version: '1', executablePath: macCli, source: 'bucket' }
        },
        ensureMacosShellProfile: profile,
      },
    })
    // The pre-install check rejects a command that now exists, including the copy we just placed.
    const fresh = () => { if (installed) throw new Error('已检测到 Antigravity 命令行') }
    const current = vi.fn()
    const eligible = vi.fn(async () => {})
    let done = false
    const job = h.service.installForWorkbench('cli', fresh, undefined, current, undefined, eligible).then(() => { done = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
      expect(profile).toHaveBeenCalledOnce()
      expect(eligible).toHaveBeenCalledBefore(profile)
      expect(current).toHaveBeenCalledBefore(profile)
      expect(done).toBe(false)
    } finally {
      release()
      await job
    }
    await h.service.installForWorkbench('cli', () => undefined)
    expect(profile).toHaveBeenCalledOnce()
    expect(h.settingsWrites).toBe(0)
    expect([...h.writes, ...h.launches, ...h.macTerminals]).toEqual([])
    expect(h.deps.fetch).not.toHaveBeenCalled()
  })

  it.each(['lease', 'eligibility'])('does not touch the Mac profile after the new agy install loses its %s', async (reason) => {
    let installed = false
    const h = harness({
      platform: 'darwin', macProcesses: '1 /sbin/launchd\n',
      overrides: {
        isPlainFile: (file) => installed && file === macCli,
        installCli: async () => {
          installed = true
          return { version: '1', executablePath: macCli, source: 'bucket' }
        },
      },
    })
    const current = () => { if (installed && reason === 'lease') throw new Error('登录状态已变化') }
    const eligible = vi.fn(async () => { if (installed && reason === 'eligibility') throw new Error('已停用') })
    const job = h.service.installForWorkbench('cli', () => undefined, undefined, current, undefined, eligible)
    await expect(job).rejects.toThrow(reason === 'lease' ? '登录状态已变化' : '已停用')
    if (reason === 'lease') expect(eligible).not.toHaveBeenCalled()
    expect(h.profiles).toBe(0)
    expect(h.settingsWrites).toBe(0)
  })

  it('keeps the synchronous workbench policy bound to each queued install', async () => {
    const h = harness({ files: [windowsDesktop] })
    const gate = vi.fn()
    const current = vi.fn()
    const pending = h.service.installForWorkbench('desktop', gate, undefined, current)
    expect(h.service.installForWorkbench('desktop', gate, undefined, current)).toBe(pending)
    await expect(h.service.installForWorkbench('desktop', gate, undefined, vi.fn())).rejects.toThrow('正在安装')
    await expect(pending).resolves.toMatchObject({ installation: 'installed' })
  })

  it('checks the current session at the last Mac bundle placement boundary', async () => {
    let current = true
    const h = harness({
      platform: 'darwin', macProcesses: '1 /sbin/launchd\n',
      overrides: {
        installDesktopMac: async ({ beforeNewInstall, assertNewInstallCurrent }) => {
          await beforeNewInstall!()
          current = false
          assertNewInstallCurrent!()
          throw new Error('must stop before placing the bundle')
        },
      },
    })
    await expect(h.service.installForWorkbench('desktop', () => undefined, undefined, () => {
      if (!current) throw new Error('登录状态已变化')
    })).rejects.toThrow('登录状态已变化')
    expect(h.settingsWrites).toBe(0)
  })

  for (const target of ['cli', 'desktop'] as const) {
    it(`rechecks all ${target} processes after hashing, then checks the session without another await`, async () => {
      const running: string[] = []
      let revoked = false
      async function attempt({ beforeNewInstall, assertStoppedForNewInstall, assertNewInstallCurrent }: {
        beforeNewInstall?(): Promise<void>
        assertStoppedForNewInstall?(): Promise<void>
        assertNewInstallCurrent?(): void
      }): Promise<never> {
        await beforeNewInstall!()
        if (!revoked) running.push(target === 'cli' ? 'D:\\other\\agy.exe' : 'D:\\other\\Antigravity.exe')
        await assertStoppedForNewInstall!()
        assertNewInstallCurrent!()
        throw new Error('must stop before handing over the file')
      }
      const h = harness({ runningWindows: running, overrides: { installCli: attempt, installDesktopWindows: attempt } })
      const gate = vi.fn(async () => undefined)
      const current = () => { if (revoked) throw new Error('登录状态已变化') }
      await expect(h.service.installForWorkbench(target, gate, undefined, current)).rejects.toThrow('正在运行')
      expect(h.commands).toHaveLength(3)
      for (const { spec, options } of h.commands) {
        expect(options).toMatchObject({ trustedOnly: true, windowsHide: true })
        expect(spec.argv.at(-2)).toBe('-EncodedCommand')
        expect(Buffer.from(spec.argv.at(-1)!, 'base64').toString('utf16le')).toBe(buildAntigravityWindowsInstallProcessScript(target))
      }
      running.length = 0
      revoked = true
      await expect(h.service.installForWorkbench(target, gate, undefined, current)).rejects.toThrow('登录状态已变化')
      expect(h.settingsWrites).toBe(0)
    })

    it(`installs only the requested ${target} once, without opening, migrating or provisioning it`, async () => {
      const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
      const gate = vi.fn(async () => undefined)
      const hasWindowsEnvironment = vi.fn(async () => true)
      const sign = vi.fn(resolveKey)
      let installed: string | undefined
      const h = harness({
        legacy: writtenEnvironment,
        overrides: {
          accountOwner: () => 'solov:7', hasWindowsEnvironment,
          enqueue: (key, task, options) => queue.enqueue(key, task, options),
          isPlainFile: (file) => file === installed,
          installCli: vi.fn(async ({ beforeNewInstall }) => {
            await beforeNewInstall!()
            installed = windowsCli
            return { version: '1', executablePath: windowsCli, source: 'bucket' as const }
          }),
          installDesktopWindows: vi.fn(async ({ beforeNewInstall }) => {
            await beforeNewInstall!()
            installed = windowsDesktop
            return { version: '1', executablePath: windowsDesktop }
          }),
        },
      })
      h.service.bindFollowKey(sign)
      const progress: AntigravityProgress[] = []
      const first = h.service.installForWorkbench(target, gate, (event) => progress.push(event))
      expect(h.service.installForWorkbench(target, gate)).toBe(first)
      const state = { installation: 'installed', configuration: 'missing', officialCredentials: 'unknown' }
      await expect(first).resolves.toEqual(state)
      expect(gate).toHaveBeenCalledTimes(4)
      await expect(h.service.installForWorkbench(target, gate)).resolves.toEqual(state)
      expect(h.deps.installCli).toHaveBeenCalledTimes(target === 'cli' ? 1 : 0)
      expect(h.deps.installDesktopWindows).toHaveBeenCalledTimes(target === 'desktop' ? 1 : 0)
      expect(progress.some((event) => event.phase === 'configuring')).toBe(false)
      expect(hasWindowsEnvironment).not.toHaveBeenCalled()
      expect(sign).not.toHaveBeenCalled()
      expect(h.settingsWrites).toBe(0)
      expect([...h.writes, ...h.legacyClears, ...h.launches, ...h.windowsTerminals]).toEqual([])
      expect(h.deps.fetch).not.toHaveBeenCalled()
    })

    it(`stops the ${target} install for running or unknown processes, failed detection or a disabled feature`, async () => {
      for (const runningWindows of [[target === 'cli' ? windowsCli : windowsDesktop], 'probe-fails'] as const) {
        const h = harness({ runningWindows: runningWindows === 'probe-fails' ? runningWindows : [...runningWindows] })
        await expect(h.service.installForWorkbench(target, () => undefined)).rejects.toThrow(/运行/)
        expect(h.deps.installCli).not.toHaveBeenCalled()
        expect(h.deps.installDesktopWindows).not.toHaveBeenCalled()
      }
      const failed = harness({ overrides: { isPlainFile: () => { throw new Error('denied') } } })
      await expect(failed.service.installForWorkbench(target, () => undefined)).rejects.toThrow('检测')
      expect(failed.commands).toEqual([])
      const disabled = harness()
      await expect(disabled.service.installForWorkbench(target, () => { throw new Error('已停用') })).rejects.toThrow('已停用')
      expect(disabled.deps.installCli).not.toHaveBeenCalled()
      expect(disabled.deps.installDesktopWindows).not.toHaveBeenCalled()
    })
  }

  it('checks for late changes after queueing and again before the desktop installer starts', async () => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    let release!: () => void
    const blocker = queue.enqueue('runtime:node', () => new Promise<void>((resolve) => { release = resolve }))
    let present = false
    const h = harness({ overrides: {
      enqueue: (key, task, options) => queue.enqueue(key, task, options),
      isPlainFile: (file) => present && file === windowsDesktop,
      installDesktopWindows: vi.fn(async ({ beforeNewInstall }) => {
        present = true
        await beforeNewInstall!()
        throw new Error('the installer must not run')
      }),
    } })
    const gate = vi.fn(async () => undefined)
    const pending = h.service.installForWorkbench('desktop', gate)
    expect(queue.snapshot().pendingKeys).toEqual([antigravityInstallQueueKey('desktop')])
    present = true
    release()
    await blocker
    await expect(pending).resolves.toMatchObject({ installation: 'installed' })
    expect(h.deps.installDesktopWindows).not.toHaveBeenCalled()
    present = false
    await expect(h.service.installForWorkbench('desktop', gate)).rejects.toThrow('已安装')
    expect(h.settingsWrites).toBe(0)
  })

  it('refuses unsupported, elevated, invalid and cancelled requests without an installer', async () => {
    const gate = vi.fn(async () => undefined)
    const linux = harness({ platform: 'linux' })
    const elevated = harness({ executionMode: 'trusted-only' })
    await expect(linux.service.installForWorkbench('desktop', gate)).rejects.toThrow('不支持')
    await expect(elevated.service.installForWorkbench('cli', gate)).rejects.toBeInstanceOf(AntigravityElevatedSessionError)
    const h = harness()
    // @ts-expect-error the runtime must reject unknown tool names too
    await expect(h.service.installForWorkbench('gemini', gate)).rejects.toThrow('未知')
    // @ts-expect-error do not permit a main-process caller to omit the workbench policy
    await expect(h.service.installForWorkbench('cli')).rejects.toThrow('无法确认安装资格')
    h.service.dispose()
    await expect(h.service.installForWorkbench('desktop', gate)).rejects.toThrow('正在退出')
    expect(gate).not.toHaveBeenCalled()
    expect([...linux.queueKeys, ...elevated.queueKeys, ...h.queueKeys]).toEqual([])
  })

  it('never writes a Mac shell profile and does not claim a successful install before a fresh probe', async () => {
    const h = harness({ platform: 'darwin', macProcesses: '1 /sbin/launchd\n' })
    await expect(h.service.installForWorkbench('cli', () => undefined)).rejects.toThrow('未能确认')
    expect(h.deps.installCli).toHaveBeenCalledOnce()
    expect(h.profiles).toBe(0)
    expect(h.settingsWrites).toBe(0)
    expect(h.macTerminals).toEqual([])
  })

  it('never merges a classic install or another authorization with a queued workbench installation', async () => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    let release!: () => void
    const blocker = queue.enqueue('runtime:git', () => new Promise<void>((resolve) => { release = resolve }))
    const sign = vi.fn(resolveKey)
    const gate = vi.fn()
    const h = harness({ overrides: { enqueue: (key, task, options) => queue.enqueue(key, task, options) } })
    const progress: AntigravityProgress[] = []
    const pending = h.service.installForWorkbench('desktop', gate, (event) => progress.push(event))
    await expect(h.service.install('desktop', sign)).rejects.toThrow('正在安装')
    const otherGate = vi.fn()
    const other = h.service.installForWorkbench('desktop', otherGate)
    expect(other).not.toBe(pending)
    await expect(other).rejects.toThrow('正在安装')
    expect(otherGate).not.toHaveBeenCalled()
    expect(progress.map((event) => event.phase)).toEqual(['queued'])
    h.service.dispose()
    await expect(pending).rejects.toThrow('正在退出')
    release()
    await blocker
    expect(gate).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(h.deps.installDesktopWindows).not.toHaveBeenCalled()
    expect(h.settingsWrites).toBe(0)
  })

  it('reserves the workbench policy before the real queue synchronously notifies listeners', async () => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    const h = harness({ files: [windowsDesktop], overrides: {
      enqueue: (key, task, options) => queue.enqueue(key, task, options),
    } })
    const gate = vi.fn()
    const otherGate = vi.fn()
    const sign = vi.fn(resolveKey)
    let classic!: ReturnType<typeof h.service.install>
    let other!: ReturnType<typeof h.service.installForWorkbench>
    let duplicate!: ReturnType<typeof h.service.installForWorkbench>
    const unsubscribe = queue.onChange(() => {
      unsubscribe()
      classic = h.service.install('desktop', sign)
      other = h.service.installForWorkbench('desktop', otherGate)
      duplicate = h.service.installForWorkbench('desktop', gate)
    })
    const started = h.service.installForWorkbench('desktop', gate)
    const [classicResult, otherResult] = await Promise.allSettled([classic, other, duplicate])
    expect(classicResult).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('正在安装') }) })
    expect(otherResult).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('正在安装') }) })
    expect(duplicate).toBe(started)
    await expect(started).resolves.toMatchObject({ installation: 'installed' })
    expect(otherGate).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(h.settingsWrites).toBe(0)
    expect(h.deps.installDesktopWindows).not.toHaveBeenCalled()
  })

  it('reserves the classic policy before the real queue synchronously notifies listeners', async () => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    const h = harness({ files: [windowsDesktop], overrides: {
      accountSource: () => 'official',
      enqueue: (key, task, options) => queue.enqueue(key, task, options),
    } })
    const gate = vi.fn()
    let nested!: ReturnType<typeof h.service.installForWorkbench>
    const unsubscribe = queue.onChange(() => {
      unsubscribe()
      nested = h.service.installForWorkbench('desktop', gate)
    })
    const started = h.service.install('desktop', resolveKey)
    await expect(nested).rejects.toThrow('正在安装')
    await started
    expect(gate).not.toHaveBeenCalled()
    expect(h.deps.installDesktopWindows).toHaveBeenCalledOnce()
  })

  it('does not reuse a classic installation even with an otherwise valid workbench request', async () => {
    const h = harness({ files: [windowsDesktop], overrides: { accountSource: () => 'official' } })
    const classic = h.service.install('desktop', resolveKey)
    const gate = vi.fn()
    await expect(h.service.installForWorkbench('desktop', gate)).rejects.toThrow('正在安装')
    await classic
    expect(gate).not.toHaveBeenCalled()
    expect(h.deps.installDesktopWindows).toHaveBeenCalledOnce()
  })

  it('checks for revoked authorization after each asynchronous process probe', async () => {
    for (const revokeAt of [1, 2]) {
      let probes = 0
      const h = harness({ overrides: {
        runCommand: async (spec) => {
          probes += 1
          return commandResult(spec, '[]')
        },
        installCli: vi.fn(async ({ beforeNewInstall }) => {
          await beforeNewInstall!()
          throw new Error('must stop before publication')
        }),
      } })
      const gate = () => { if (probes >= revokeAt) throw new Error('登录状态已变化') }
      await expect(h.service.installForWorkbench('cli', gate)).rejects.toThrow('登录状态已变化')
      expect(h.deps.installCli).toHaveBeenCalledTimes(revokeAt - 1)
      expect(h.settingsWrites).toBe(0)
    }
  })

  it('rechecks eligibility and running processes before placing a Mac app from a completed download', async () => {
    const gate = vi.fn(async () => undefined)
    let processes = '1 /sbin/launchd\n'
    const h = harness({
      platform: 'darwin',
      overrides: {
        runCommand: async (spec) => commandResult(spec, processes),
        installDesktopMac: async ({ beforeNewInstall }) => {
          processes += '24 /Users/another/Antigravity.app/Contents/MacOS/Antigravity\n'
          await beforeNewInstall!()
          throw new Error('must stop before placement')
        },
      },
    })
    await expect(h.service.installForWorkbench('desktop', gate)).rejects.toThrow('正在运行')
    expect(gate).toHaveBeenCalledTimes(3)
    expect(h.settingsWrites).toBe(0)
    expect(h.launches).toEqual([])
  })

  it('stops before publishing when a feature is disabled during download and releases the failed task', async () => {
    const h = harness({ overrides: {
      installCli: async ({ beforeNewInstall }) => {
        await beforeNewInstall!()
        throw new Error('must stop before publication')
      },
    } })
    const gate = vi.fn<() => Promise<void>>(async () => { throw new Error('安装已停用') })
      .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    await expect(h.service.installForWorkbench('cli', gate)).rejects.toThrow('安装已停用')
    await expect(h.service.installForWorkbench('cli', gate)).rejects.toThrow('安装已停用')
    expect(gate).toHaveBeenCalledTimes(4)
    expect(h.settingsWrites).toBe(0)
  })
})

describe('createAntigravityService install', () => {
  it('removes only the cancelled Antigravity install from the queue without configuring it', async () => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    let release!: () => void
    const blocker = queue.enqueue('runtime:node', () => new Promise<void>((resolve) => { release = resolve }))
    const h = harness({ overrides: { enqueue: (key, task, options) => queue.enqueue(key, task, options) } })
    const request = new AbortController()
    const resolve = vi.fn(resolveKey)
    const result = h.service.install('desktop', resolve, undefined, request.signal).catch((error: unknown) => error)
    expect(queue.snapshot().pendingKeys).toEqual([antigravityInstallQueueKey('desktop')])
    request.abort(new Error('已取消安装'))
    const afterCancel = queue.snapshot()
    release()
    await blocker
    expect(await result).toBe(request.signal.reason)
    expect(afterCancel.pendingKeys).toEqual([])
    expect(afterCancel.activeKeys).toEqual(['runtime:node'])
    expect(h.deps.installDesktopWindows).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
    expect(h.settingsWrites).toBe(0)
  })

  it.each(['win32', 'darwin'] as const)('isolates a cancelled CLI download from the desktop install on %s', async (platform) => {
    const request = new AbortController()
    const resolve = vi.fn(resolveKey)
    const h = harness({
      platform, overrides: {
        accountSource: () => 'official',
        installCli: async ({ signal }) => {
          request.abort(new Error('已取消安装'))
          signal?.throwIfAborted()
          throw new Error('取消没有传到下载')
        },
      },
    })
    const failed = vi.fn()
    const desktop = h.service.install('desktop', resolve, undefined, new AbortController().signal, failed)
    await expect(h.service.install('cli', resolve, undefined, request.signal, failed)).rejects.toBe(request.signal.reason)
    await expect(desktop).resolves.toHaveProperty('status')
    // 客户自己取消的不算安装失败，不进每天的失败统计。
    expect(failed).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
    expect(h.settingsWrites).toBe(0)
    expect(h.profiles).toBe(0)
  })

  for (const platform of ['win32', 'darwin'] as const) {
    it(`aborts Antigravity downloads and skips configuration at shutdown on ${platform}`, async () => {
      const signals: Array<AbortSignal | undefined> = []
      const resolve = vi.fn(resolveKey)
      const h = harness({
        platform,
        overrides: {
          installCli: async ({ signal }) => {
            signals.push(signal)
            return { version: '1', executablePath: windowsCli, source: 'bucket' }
          },
          installDesktopWindows: async ({ signal }) => {
            signals.push(signal)
            return { version: '1', executablePath: windowsDesktop }
          },
          installDesktopMac: async ({ signal }) => {
            signals.push(signal)
            return { version: '1', path: macBundle }
          },
        },
      })
      const cli = h.service.install('cli', resolve)
      const desktop = h.service.install('desktop', resolve)
      expect(signals).toHaveLength(2)
      h.service.dispose()
      expect(signals.map((signal) => signal?.aborted)).toEqual([true, true])
      await expect(cli).rejects.toThrow('正在退出')
      await expect(desktop).rejects.toThrow('正在退出')
      await expect(h.service.install('cli', resolve)).rejects.toThrow('正在退出')
      expect(signals).toHaveLength(2)
      expect(resolve).not.toHaveBeenCalled()
      expect(h.writes).toEqual([])
    })
  }

  it('removes an Antigravity install waiting behind a system installer on shutdown', async () => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    let release!: () => void
    const blocker = queue.enqueue('runtime:node', () => new Promise<void>((resolve) => { release = resolve }))
    const h = harness({ overrides: { enqueue: (key, task, options) => queue.enqueue(key, task, options) } })
    const install = h.service.install('desktop', resolveKey)
    expect(queue.snapshot().pendingKeys).toEqual([antigravityInstallQueueKey('desktop')])
    h.service.dispose()
    expect(queue.snapshot().pendingKeys).toEqual([])
    release()
    await blocker
    await expect(install).rejects.toThrow('正在退出')
    expect(h.deps.installDesktopWindows).not.toHaveBeenCalled()
  })

  it('installs agy in the install queue, then writes settings from the resolved key', async () => {
    const progress: AntigravityProgress[] = []
    const h = harness({ files: [windowsCli], stored: writtenEnvironment })
    const result = await h.service.install('cli', resolveKey, (event) => progress.push(event))
    expect(h.queueKeys).toEqual(['antigravity:install:cli'])
    expect(h.deps.installCli).toHaveBeenCalledWith(expect.objectContaining({ executionMode: 'same-user', platform: 'win32', homeDirectory: windowsHome }))
    expect(progress).toEqual([
      { target: 'cli', phase: 'downloading', percent: 50 },
      { target: 'cli', phase: 'configuring', percent: null },
    ])
    expect(h.writes).toEqual([writtenEnvironment])
    expect(h.settingsWrites).toBe(1)
    expect(result).toEqual({ status: { supported: true, cliInstalled: true, desktopInstalled: false, configured: true } })
  })

  it('still writes the settings when agy is placed but Windows will not add it to the user PATH', async () => {
    const refusal = new Error('registry write refused')
    const h = harness({
      files: [windowsCli],
      stored: writtenEnvironment,
      overrides: {
        installCli: vi.fn(async (install) => {
          install.onUserPathFailed?.(refusal)
          return { version: '1.5.15', executablePath: windowsCli, source: 'bucket' as const, userPath: 'failed' as const }
        }),
      },
    })
    const result = await h.service.install('cli', resolveKey)
    expect(h.writes).toEqual([writtenEnvironment])
    expect(result).toEqual({ status: { supported: true, cliInstalled: true, desktopInstalled: false, configured: true } })
    const warning = h.logs.find((entry) => entry.event === 'antigravity.cli.user-path-failed')
    expect(warning).toMatchObject({ level: 'warn', detail: { error: refusal } })
    expect(h.logs.find((entry) => entry.event === 'antigravity.cli.installed')?.detail).toMatchObject({ userPath: 'failed' })
  })

  it('says the install is queued while another installer runs, and goes back to preparing once its turn comes', async () => {
    // yoyo 2026-12-04「排队字改」：桌面端要跑谷歌的安装程序，同一时刻只能有一个系统安装程序在跑。
    const progress: AntigravityProgress[] = []
    const h = harness({
      files: [windowsDesktop],
      overrides: {
        enqueue: (_key, task, options) => {
          options?.waitNotice?.waiting()
          options?.waitNotice?.started?.()
          return task()
        },
      },
    })
    await h.service.install('desktop', resolveKey, (event) => progress.push(event))
    expect(progress.slice(0, 2)).toEqual([
      { target: 'desktop', phase: 'queued', percent: null },
      { target: 'desktop', phase: 'preparing', percent: null },
    ])
  })

  it('keeps a finished install when the key cannot be resolved', async () => {
    const h = harness({ files: [windowsDesktop] })
    const result = await h.service.install('desktop', () => Promise.reject(new Error('服务暂时不可用')))
    expect(h.deps.installDesktopWindows).toHaveBeenCalledOnce()
    expect(h.writes).toEqual([])
    expect(result).toEqual({ status: { supported: true, cliInstalled: false, desktopInstalled: true, configured: false }, configureError: '服务暂时不可用' })
    expect(h.logs.map((entry) => entry.event)).toContain('antigravity.settings.failed')
  })

  it('writes the settings file without starting PowerShell or telling the system anything', async () => {
    // 12-04 yoyo 真机：写用户环境变量时通知窗口拖过时限，装好以后弹了一整屏命令。设置文件这一步没有这一声。
    const announceWindowsEnvironment = vi.fn(async () => undefined)
    const readWindowsEnvironment = vi.fn(async () => ({}))
    const h = harness({ files: [windowsDesktop], stored: writtenEnvironment, overrides: { announceWindowsEnvironment, readWindowsEnvironment } })
    const result = await h.service.install('desktop', resolveKey)
    expect(result).toEqual({ status: { supported: true, cliInstalled: false, desktopInstalled: true, configured: true } })
    expect(h.writes).toEqual([writtenEnvironment])
    expect(announceWindowsEnvironment).not.toHaveBeenCalled()
    // reg.exe said an older version left nothing behind, so the PowerShell read never ran.
    expect(readWindowsEnvironment).not.toHaveBeenCalled()
    expect(h.commands.filter((entry) => entry.spec.executable.endsWith('powershell.exe'))).toEqual([])
  })

  it('does not write the key it got for one account after the account changed during the install', async () => {
    // #2375 B01：签好上一个账号的密钥以后、真要写之前换了账号，那把不写；客户重试时按新账号签、写。
    let owner = 'solov:7'
    const keys: string[] = []
    const h = harness({ files: [windowsDesktop], overrides: { accountOwner: () => owner } })
    const resolveForOwner = async () => {
      keys.push(owner)
      const key = await resolveKey()
      owner = 'solov:8'
      return key
    }
    const result = await h.service.install('desktop', resolveForOwner)
    expect(h.writes).toEqual([])
    expect(result.configureError).toBe(staleAccountMessage)
    const retried = await h.service.install('desktop', async () => {
      keys.push(owner)
      return resolveKey()
    })
    expect(keys).toEqual(['solov:7', 'solov:8'])
    expect(h.writes).toEqual([writtenEnvironment])
    expect(retried.configureError).toBeUndefined()
  })

  it('logs the whole failure, cause included, when the settings were not written', async () => {
    const cause = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    const failure = new Error('Antigravity 的设置在读取过程中发生变化', { cause })
    const h = harness({ files: [windowsDesktop], overrides: { writeSettingsFile: async () => { throw failure } } })
    const result = await h.service.install('desktop', resolveKey)
    expect(result.configureError).toBe('Antigravity 的设置在读取过程中发生变化')
    expect(h.logs).toContainEqual(expect.objectContaining({ event: 'antigravity.settings.failed', detail: { target: 'desktop', error: failure } }))
  })

  it('does not write settings when the install itself fails', async () => {
    const installCli = vi.fn(async () => { throw new Error('下载失败') })
    const key = vi.fn(resolveKey)
    const h = harness({ overrides: { installCli } })
    await expect(h.service.install('cli', key)).rejects.toThrow('下载失败')
    expect(key).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('installs the Mac app through the desktop source table and maps its phases', async () => {
    const progress: AntigravityProgress[] = []
    const h = harness({ platform: 'darwin', architecture: 'x64', directories: [macBundle] })
    await h.service.install('desktop', resolveKey, (event) => progress.push(event))
    expect(h.deps.installDesktopMac).toHaveBeenCalledWith(expect.objectContaining({ tool: 'antigravityDesktop', architecture: 'x64', userHome: macHome }))
    expect(progress[0]).toEqual({ target: 'desktop', phase: 'verifying', percent: null })
    expect(h.writes).toEqual([writtenEnvironment])
  })

  it('hands both desktop installers the bucket and logs why it was passed over', async () => {
    const reason = 'antigravity-windows-x64：存储桶清单返回 HTTP 404'
    const installDesktopWindows = vi.fn(async (install: Parameters<NonNullable<AntigravityServiceDependencies['installDesktopWindows']>>[0]) => {
      install.bucket?.onFallback?.(reason)
      return { version: '2.34.0', executablePath: windowsDesktop }
    })
    const windows = harness({ files: [windowsDesktop], overrides: { installDesktopWindows } })
    await windows.service.install('desktop', resolveKey)
    expect(windows.logs).toContainEqual({
      level: 'warn', event: 'antigravity.desktop.bucket-fallback', message: 'Antigravity 桌面端存储桶这一路没走通，改去谷歌下载', detail: { detail: reason },
    })

    const mac = harness({ platform: 'darwin', directories: [macBundle] })
    await mac.service.install('desktop', resolveKey)
    expect(mac.deps.installDesktopMac).toHaveBeenCalledWith(expect.objectContaining({ bucket: { onFallback: expect.any(Function) } }))
  })

  it('refuses an unknown target and an unsupported computer', async () => {
    const h = harness()
    // @ts-expect-error the IPC parser only lets cli and desktop through
    await expect(h.service.install('gemini', resolveKey)).rejects.toThrow('未知的 Antigravity 安装项')
    const linux = harness({ platform: 'linux', architecture: 'x64' })
    await expect(linux.service.install('cli', resolveKey)).rejects.toThrow('不支持 Antigravity')
    expect(linux.queueKeys).toEqual([])
  })
})

describe('createAntigravityService configure', () => {
  it('refuses an elevated Windows session before asking for a key', async () => {
    const key = vi.fn(resolveKey)
    const h = harness({ executionMode: 'trusted-only' })
    await expect(h.service.configure(key)).rejects.toBeInstanceOf(AntigravityElevatedSessionError)
    await expect(h.service.openDesktop(key)).rejects.toBeInstanceOf(AntigravityElevatedSessionError)
    await expect(h.service.openCli(windowsWorkspace, key)).rejects.toBeInstanceOf(AntigravityElevatedSessionError)
    expect(key).not.toHaveBeenCalled()
    expect(h.queueKeys).toEqual([])
  })

  it('ignores the Windows execution mode on macOS', async () => {
    const h = harness({ platform: 'darwin', executionMode: 'trusted-only' })
    await h.service.configure(resolveKey)
    expect(h.writes).toEqual([writtenEnvironment])
  })

  it('reads the gateway address once per write', async () => {
    let calls = 0
    const h = harness({ overrides: { gatewayBaseUrl: () => { calls += 1; return calls === 1 ? gatewayBaseUrl : 'https://xm.solov.cc' } } })
    await h.service.configure(resolveKey)
    expect(h.writes[0].AGY_LLM_GATEWAY_URL).toBe(gatewayBaseUrl)
  })

  it('never puts the key in a log entry, whatever the key', async () => {
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[A-Za-z0-9._~+/=-]{8,64}$/), async (key) => {
      const h = harness({ platform: 'darwin', directories: [macBundle], files: [macExecutable] })
      await h.service.configure(() => Promise.resolve({ ...managedKey, key }))
      await h.service.openDesktop(() => Promise.resolve({ ...managedKey, key }))
      expect(JSON.stringify(h.logs)).not.toContain(key)
      expect(h.launches).toHaveLength(1)
      expect(h.launches.every((plan) => !plan.argv.some((argument) => argument.includes(key)))).toBe(true)
    }), { numRuns: 40 })
  })
})

describe('Antigravity settings across Windows manager restarts', () => {
  const directories: string[] = []
  const writtenAt = 1_764_000_000_000
  const timeFile = 'antigravity-settings-written-at'

  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
  })

  function dataDirectory(): string {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-time-')))
    directories.push(directory)
    return directory
  }

  function reopen(managerDataDirectory: string, runningWindows: HarnessOptions['runningWindows']) {
    return harness({
      files: [windowsDesktop], runningWindows, writeOutcome: 'unchanged',
      overrides: { managerDataDirectory, now: () => writtenAt + 60_000 },
    })
  }

  it('still asks to close a desktop started before a write in the previous manager session', async () => {
    const managerDataDirectory = dataDirectory()
    const previous = harness({ overrides: { managerDataDirectory, now: () => writtenAt } })
    await previous.service.configure(resolveKey)
    previous.service.dispose()

    const current = reopen(managerDataDirectory, [windowsProcess(windowsDesktop, writtenAt - 1)])
    await expect(current.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(current.launches).toEqual([])
    expect(fs.readFileSync(path.join(managerDataDirectory, timeFile), 'utf8')).toBe(String(writtenAt))
  })

  it.runIf(process.platform === 'win32')('does not mistake an unrelated preference edit for a new gateway', async () => {
    const userHome = dataDirectory()
    const managerDataDirectory = path.join(userHome, 'manager')
    const overrides = { userHome, managerDataDirectory, writeSettingsFile: writeAntigravityConfigFile, readSettingsFile: readAntigravityConfigFile }
    const previous = harness({ overrides: { ...overrides, now: () => writtenAt } })
    await previous.service.configure(resolveKey)
    previous.service.dispose()
    const config = antigravityConfigFilePath(userHome)
    const edited = JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), userSettings: { theme: 'light' } })
    fs.writeFileSync(config, edited)
    const current = harness({
      files: [windowsDesktop], runningWindows: [windowsProcess(windowsDesktop, writtenAt + 1)],
      overrides: { ...overrides, now: () => writtenAt + 60_000 },
    })
    await expect(current.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(fs.readFileSync(config, 'utf8')).toBe(edited)
    expect(fs.existsSync(path.join(managerDataDirectory, timeFile))).toBe(false)
  })

  it('remembers a migrated gateway even if there are no legacy values left to remove', async () => {
    const managerDataDirectory = dataDirectory()
    const previous = harness({
      files: [windowsDesktop], legacy: writtenEnvironment,
      overrides: { managerDataDirectory, now: () => writtenAt, accountOwner: () => 'test-owner', clearWindowsEnvironment: async () => 'unchanged' },
    })
    await previous.service.follow('account-changed')
    expect(previous.writes).toHaveLength(1)
    await expect(reopen(managerDataDirectory, [windowsDesktop]).service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
  })

  it('saves the time of a verified removal even when the manager directory is new', async () => {
    const managerDataDirectory = path.join(dataDirectory(), 'manager')
    const h = harness({
      files: [windowsDesktop], legacy: writtenEnvironment,
      overrides: {
        managerDataDirectory, now: () => writtenAt, accountSource: () => 'official', saveAccountSource: async () => undefined,
        externalGatewayBackupPath: path.join(managerDataDirectory, 'external.json'),
      },
    })
    await h.service.switchSource('official', resolveKey)
    expect(h.legacyClears).toEqual([writtenEnvironment])
    expect(fs.readdirSync(managerDataDirectory)).toEqual([timeFile])
    expect(fs.readFileSync(path.join(managerDataDirectory, timeFile), 'utf8')).toBe(String(writtenAt))
  })

  it('ignores broken or future records and keeps the in-memory check when saving fails', async () => {
    const directory = dataDirectory()
    const record = path.join(directory, timeFile)
    for (const value of ['invalid', '0', '-1', '1.5', '1e9', String(writtenAt + 120_000), '9'.repeat(100)]) {
      fs.writeFileSync(record, value)
      await expect(reopen(directory, [windowsDesktop]).service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    }
    const current = harness({
      files: [windowsDesktop], runningWindows: [windowsDesktop],
      overrides: { managerDataDirectory: record, now: () => writtenAt },
    })
    await current.service.configure(resolveKey)
    current.deps.writeSettingsFile = async () => 'unchanged'
    await expect(current.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(current.logs.map((entry) => entry.event)).toContain('antigravity.settings.time-not-saved')
  })

  it('keeps the time through a failed probe and forgets it only after a confirmed fresh launch', async () => {
    const directory = dataDirectory()
    const previous = harness({ overrides: { managerDataDirectory: directory, now: () => writtenAt } })
    await previous.service.configure(resolveKey)
    await expect(reopen(directory, 'probe-fails').service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    const unknown = [{ path: windowsDesktop, started: '' }]
    for (const processes of [unknown, [windowsProcess(windowsDesktop, writtenAt)]]) {
      await expect(reopen(directory, processes).service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    }
    await expect(reopen(directory, [windowsProcess(windowsDesktop, writtenAt + 1)]).service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    await expect(reopen(directory, unknown).service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
  })

  it('remembers a switch back to the official account without storing the old gateway', async () => {
    const managerDataDirectory = dataDirectory()
    const previous = harness({
      stored: writtenEnvironment,
      overrides: { managerDataDirectory, now: () => writtenAt, saveAccountSource: async () => undefined },
    })
    await previous.service.switchSource('official', resolveKey)
    const current = reopen(managerDataDirectory, [windowsDesktop])
    current.deps.accountSource = () => 'official'
    await expect(current.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(current.writes).toEqual([])
  })

  it('does not clear a concurrent settings write when the earlier launch finishes', async () => {
    const managerDataDirectory = dataDirectory()
    const current = harness({
      files: [windowsDesktop],
      overrides: {
        managerDataDirectory, now: () => writtenAt,
        launchProcess: async () => {
          await current.service.configure(resolveKey)
          return 42
        },
      },
    })
    await expect(current.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(current.writes).toHaveLength(2)
    await expect(reopen(managerDataDirectory, [windowsDesktop]).service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
  })

  it('does not use a Windows write time to decide whether to focus a Mac app', async () => {
    const managerDataDirectory = dataDirectory()
    const previous = harness({ overrides: { managerDataDirectory, now: () => writtenAt } })
    await previous.service.configure(resolveKey)
    const mac = harness({
      platform: 'darwin', directories: [macBundle], files: [macExecutable],
      overrides: { managerDataDirectory, now: () => writtenAt + 120_000 },
    })
    await expect(mac.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    await expect(reopen(managerDataDirectory, [windowsProcess(windowsDesktop, writtenAt + 1)]).service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
  })
})

describe('createAntigravityService openDesktop on Windows', () => {
  it('says the app is missing before writing anything', async () => {
    const h = harness()
    await expect(h.service.openDesktop(resolveKey)).rejects.toThrow('未检测到 Antigravity，请先安装')
    expect(h.writes).toEqual([])
  })

  // yoyo 12-04「反重力Windows中文」：不再交给资源管理器（带不上调试口参数），星芒直接起它，设置在环境里直接交过去。
  it('writes settings and starts the unsigned app itself with the settings in its environment, without a signature check', async () => {
    const verifyWindowsCli = vi.fn()
    const h = harness({ files: [windowsDesktop], overrides: { verifyWindowsCli } })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.queueKeys).toEqual([antigravityDesktopLaunchQueueKey])
    expect(h.writes).toEqual([writtenEnvironment])
    // A GUI program started hidden would never show its window.
    expect(h.launches).toEqual([expect.objectContaining({ executable: windowsDesktop, argv: [], cwd: windowsHome, windowsHide: false })])
    expect(h.launches[0].env).toEqual(expect.objectContaining(writtenEnvironment))
    expect(h.launches[0].argv.join(' ')).not.toContain(managedKey.key)
    expect(h.launches.some((plan) => /explorer\.exe$/i.test(plan.executable))).toBe(false)
    expect(verifyWindowsCli).not.toHaveBeenCalled()
    const probe = h.commands.find((entry) => entry.spec.executable.endsWith('powershell.exe'))
    expect(probe?.options).toEqual(expect.objectContaining({ trustedOnly: true }))
  })

  it('asks to close a running app that has the old settings', async () => {
    const h = harness({ files: [windowsDesktop], runningWindows: [windowsDesktop], writeOutcome: 'written' })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(h.launches).toEqual([])
  })

  it('keeps asking to close a running app it already asked about, even once the settings stop changing', async () => {
    const h = harness({ files: [windowsDesktop], runningWindows: [windowsDesktop], writeOutcome: 'written' })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    h.deps.writeSettingsFile = async () => 'unchanged'
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(h.launches).toEqual([])
  })

  it('brings a running app forward when the settings did not change', async () => {
    const h = harness({ files: [windowsDesktop], runningWindows: [windowsDesktop], writeOutcome: 'unchanged' })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    // The second copy hands over to the running one and quits.
    expect(h.launches).toEqual([expect.objectContaining({ executable: windowsDesktop, argv: [] })])
  })

  it('still opens when it cannot tell whether the app is running', async () => {
    const h = harness({ files: [windowsDesktop], runningWindows: 'probe-fails' })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.logs.map((entry) => entry.event)).toContain('antigravity.desktop.process-probe-failed')
  })

  it('asks to close a running app when installing or opening the command line changed the settings behind it', async () => {
    for (const change of ['install', 'open-cli'] as const) {
      const h = harness({ files: [windowsCli, windowsDesktop], runningWindows: [windowsDesktop], writeOutcome: 'written' })
      if (change === 'install') await h.service.install('cli', resolveKey)
      else await h.service.openCli(windowsWorkspace, resolveKey)
      // 点「打开」时设置已经是这一份（unchanged），开着的桌面端却早于命令行那一步的改写（复查 A 第 3 轮）。
      h.deps.writeSettingsFile = async () => 'unchanged'
      await expect(h.service.openDesktop(resolveKey), change).resolves.toEqual({ opened: false, closeFirst: true })
      expect(h.launches, change).toEqual([])
    }
  })

  // 复查第 3 块 A7：以前要等补发的系统通知发完（最长两分钟）才起，升级后第一次打开干等。设置是直接交给它的，不靠这声通知。
  it('starts the app at once while an announcement is still going out after taking away the old environment values', async () => {
    let finish: () => void = () => undefined
    const announceWindowsEnvironment = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const h = harness({
      files: [windowsDesktop],
      legacy: writtenEnvironment,
      overrides: {
        announceWindowsEnvironment,
        clearWindowsEnvironment: async (_expected, options) => {
          options?.unannounced?.(new Error('stopped'))
          return 'removed'
        },
      },
    })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(announceWindowsEnvironment).toHaveBeenCalledOnce()
    expect(h.launches).toHaveLength(1)
    expect(h.launches[0].env).toEqual(expect.objectContaining(writtenEnvironment))
    finish()
  })

  it('does not later ask to close the app it started itself while that announcement was still going out', async () => {
    let now = 1_000
    let finish: () => void = () => undefined
    const options: HarnessOptions = {
      files: [windowsDesktop],
      legacy: writtenEnvironment,
      runningWindows: [],
      overrides: {
        now: () => now,
        announceWindowsEnvironment: () => new Promise<void>((resolve) => { finish = resolve }),
        clearWindowsEnvironment: async (_expected, clearOptions) => {
          clearOptions?.unannounced?.(new Error('stopped'))
          return 'removed'
        },
      },
    }
    const h = harness(options)
    now = 2_000
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    options.runningWindows = [windowsProcess(windowsDesktop, 2_001)]
    now = 90_000
    finish()
    await vi.waitFor(() => expect(h.logs.map((entry) => entry.event)).toContain('antigravity.settings.announced'))
    h.deps.writeSettingsFile = async () => 'unchanged'
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches).toHaveLength(2)
  })

  it('still asks to close an app opened from the Start menu before the one it started while the announcement was going out', async () => {
    let now = 1_000
    let finish: () => void = () => undefined
    const h = harness({
      files: [windowsDesktop],
      legacy: writtenEnvironment,
      // 撤掉旧环境变量后、补发的通知还没发完时从开始菜单打开的那一份：资源管理器还给着旧的，它盖过设置文件。
      runningWindows: [windowsProcess(windowsDesktop, 1_500)],
      overrides: {
        now: () => now,
        announceWindowsEnvironment: () => new Promise<void>((resolve) => { finish = resolve }),
        clearWindowsEnvironment: async (_expected, options) => {
          options?.unannounced?.(new Error('stopped'))
          return 'removed'
        },
      },
    })
    await h.service.configure(resolveKey)
    h.deps.writeSettingsFile = async () => 'unchanged'
    now = 2_000
    // 补发还没发完，那一份起得比撤设置晚，这一下认不出它是旧的，照常打开（开着的那一份被叫到前面）。
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    now = 90_000
    finish()
    await vi.waitFor(() => expect(h.logs.map((entry) => entry.event)).toContain('antigravity.settings.announced'))
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(h.launches).toHaveLength(1)
  })

  it('still opens once a second try at the announcement fails too, and only logs it', async () => {
    const h = harness({
      files: [windowsDesktop],
      legacy: writtenEnvironment,
      overrides: {
        announceWindowsEnvironment: async () => { throw new Error('stopped again') },
        clearWindowsEnvironment: async (_expected, options) => {
          options?.unannounced?.(new Error('stopped'))
          return 'removed'
        },
      },
    })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.logs.map((entry) => entry.event)).toEqual(expect.arrayContaining(['antigravity.settings.unannounced', 'antigravity.settings.announce-failed']))
  })

  it('asks to close an app started before a late announcement went out, even when the settings stopped changing', async () => {
    let now = 1_000
    let finish: () => void = () => undefined
    const h = harness({
      files: [windowsDesktop],
      legacy: writtenEnvironment,
      // 撤掉旧环境变量、补发的通知还没发完时从开始菜单打开的那一份：资源管理器还给着旧的，它盖过设置文件。
      runningWindows: [windowsProcess(windowsDesktop, 1_500)],
      overrides: {
        now: () => now,
        announceWindowsEnvironment: () => new Promise<void>((resolve) => { finish = resolve }),
        clearWindowsEnvironment: async (_expected, options) => {
          options?.unannounced?.(new Error('stopped'))
          return 'removed'
        },
      },
    })
    await h.service.configure(resolveKey)
    now = 2_000
    finish()
    h.deps.writeSettingsFile = async () => 'unchanged'
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(h.launches).toEqual([])
  })

  it('does not open when the key cannot be resolved', async () => {
    const h = harness({ files: [windowsDesktop] })
    await expect(h.service.openDesktop(() => Promise.reject(new Error('服务暂时不可用')))).rejects.toThrow('服务暂时不可用')
    expect(h.launches).toEqual([])
  })

  it('neither writes settings nor opens anything once the account the click was queued for has changed', async () => {
    const enqueued: Array<{ signal?: AbortSignal } | undefined> = []
    const h = harness({ files: [windowsDesktop, windowsCli], overrides: { enqueue: (_key, task, options) => { enqueued.push(options); return task() } } })
    const controller = new AbortController()
    const changed: QueuedAccountWork = { signal: controller.signal, run: async () => { throw new Error(staleAccountMessage) }, isCurrent: () => false }
    await expect(h.service.openDesktop(resolveKey, changed)).rejects.toThrow(staleAccountMessage)
    await expect(h.service.openCli(windowsWorkspace, resolveKey, changed)).rejects.toThrow(staleAccountMessage)
    // The queue drops a waiting open as soon as the account starts changing.
    expect(enqueued).toEqual([{ signal: controller.signal }, { signal: controller.signal }])
    expect(h.writes).toEqual([])
    expect(h.launches).toEqual([])
    expect(h.windowsTerminals).toEqual([])
  })
})

describe('createAntigravityService openDesktop on macOS', () => {
  it('verifies the bundle, then starts its main program with the settings in the environment only', async () => {
    const h = harness({ platform: 'darwin', directories: [macBundle], files: [macExecutable] })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    const codesign = h.commands.find((entry) => entry.spec.executable === '/usr/bin/codesign')
    expect(codesign?.spec.argv).toEqual(expect.arrayContaining(['--deep', macBundle]))
    expect(codesign?.spec.argv.join(' ')).toContain('EQHXZ8M8AV')
    expect(codesign?.spec.argv.join(' ')).toContain('com.google.antigravity')
    expect(h.launches).toHaveLength(1)
    expect(h.launches[0]).toEqual(expect.objectContaining({ executable: macExecutable, argv: [], cwd: macHome }))
    expect(h.launches[0].env).toEqual(expect.objectContaining(writtenEnvironment))
  })

  it('refuses a bundle that is not Google\'s and writes nothing', async () => {
    for (const exitCode of [1, 3]) {
      const h = harness({ platform: 'darwin', directories: [macBundle], files: [macExecutable], codesignExit: exitCode })
      await expect(h.service.openDesktop(resolveKey)).rejects.toThrow('不是 Google 官方签名版本，星芒不会打开它')
      expect(h.writes).toEqual([])
      expect(h.launches).toEqual([])
    }
  })

  it('refuses a bundle executable name that leaves Contents/MacOS', async () => {
    const h = harness({ platform: 'darwin', directories: [macBundle], files: [macExecutable], bundleExecutable: '../../../../bin/sh' })
    await expect(h.service.openDesktop(resolveKey)).rejects.toThrow('不是 Google 官方签名版本，星芒不会打开它')
    expect(h.launches).toEqual([])
  })

  it('asks to close an app it did not start, and only focuses the one it started with the same settings', async () => {
    const h = harness({ platform: 'darwin', directories: [macBundle], files: [macExecutable], macProcesses: `  77 ${macExecutable}`, launchPid: 4242 })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(h.launches).toEqual([])

    const ours = harness({ platform: 'darwin', directories: [macBundle], files: [macExecutable], launchPid: 4242 })
    await ours.service.openDesktop(resolveKey)
    ours.setMacProcesses(`  4242 ${macExecutable}`)
    await expect(ours.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(ours.launches).toHaveLength(1)
    expect(ours.commands.some((entry) => entry.spec.executable === '/usr/bin/open' && entry.spec.argv.join(' ') === `-a ${macBundle}`)).toBe(true)

    await expect(ours.service.openDesktop(() => Promise.resolve({ ...managedKey, models: ['gemini-4-argon'] }))).resolves.toEqual({ opened: false, closeFirst: true })
  })
})

// yoyo 11-26「反重力调试口同意」「反重力默认中文」：从星芒打开时带一个本机调试口，起来以后换成中文。
describe('createAntigravityService opening the desktop app in Chinese', () => {
  const packPath = resolveBundledAntigravityChinesePackPath(process.cwd())

  function chineseHarness(options: HarnessOptions = {}) {
    const watches: Array<{ options: AntigravityDesktopChineseOptions, stop: ReturnType<typeof vi.fn> }> = []
    const pickDebugPort = vi.fn(async () => 41234)
    const watchDesktopChinese = vi.fn((watchOptions: AntigravityDesktopChineseOptions): AntigravityDesktopChineseWatch => {
      const stop = vi.fn()
      watches.push({ options: watchOptions, stop })
      return { settled: new Promise(() => undefined), stop }
    })
    const h = harness({
      platform: 'darwin', directories: [macBundle], files: [macExecutable], ...options,
      overrides: { desktopChinesePackPath: packPath, pickDebugPort, watchDesktopChinese, ...options.overrides },
    })
    return Object.assign(h, { watches, pickDebugPort, watchDesktopChinese })
  }

  it('starts the app with a loopback debugging port and watches the process it started', async () => {
    const h = chineseHarness()
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches).toHaveLength(1)
    expect(h.launches[0].argv).toEqual(['--remote-debugging-port=41234'])
    expect(h.launches[0].env).toEqual(expect.objectContaining(writtenEnvironment))
    expect(h.watches).toHaveLength(1)
    const watched = h.watches[0].options
    expect(watched).toEqual(expect.objectContaining({ port: 41234, processId: 4242 }))
    expect(watched.injection).toContain('"新建对话"')
    expect(watched.injection).toContain('"depth":"deep"')
    // The key travels in the environment only, never on the command line or in the injected script.
    expect(h.launches[0].argv.join(' ')).not.toContain(managedKey.key)
    expect(watched.injection).not.toContain(managedKey.key)

    await expect(watched.resolveListeners(41234)).resolves.toEqual([])
    const lookup = h.commands.find((entry) => entry.spec.executable === '/usr/sbin/lsof')
    expect(lookup?.spec.argv).toEqual(['-nP', '-iTCP:41234', '-sTCP:LISTEN', '-Fpn'])
  })

  it('only focuses the app it already started, without a second port or watcher', async () => {
    const h = chineseHarness()
    await h.service.openDesktop(resolveKey)
    h.setMacProcesses(`  4242 ${macExecutable}`)
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches).toHaveLength(1)
    expect(h.pickDebugPort).toHaveBeenCalledTimes(1)
    expect(h.watches).toHaveLength(1)
    expect(h.watches[0].stop).not.toHaveBeenCalled()
  })

  it('stops the previous watcher when it starts the app again', async () => {
    const h = chineseHarness()
    await h.service.openDesktop(resolveKey)
    await h.service.openDesktop(resolveKey)
    expect(h.launches).toHaveLength(2)
    expect(h.watches).toHaveLength(2)
    expect(h.watches[0].stop).toHaveBeenCalledTimes(1)
    expect(h.watches[1].stop).not.toHaveBeenCalled()
  })

  it('opens in English without a port when the word list cannot be read', async () => {
    const h = chineseHarness({ overrides: { desktopChinesePackPath: path.join(os.tmpdir(), 'xingmang-missing-antigravity-zh-CN.json') } })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches[0].argv).toEqual([])
    expect(h.pickDebugPort).not.toHaveBeenCalled()
    expect(h.watches).toEqual([])
    expect(h.logs).toContainEqual(expect.objectContaining({ level: 'warn', event: 'antigravity.desktop.chinese.unavailable' }))
  })

  it('opens in English without a port when no free port can be picked', async () => {
    const h = chineseHarness({ overrides: { pickDebugPort: async () => { throw new Error('EADDRINUSE') } } })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches[0].argv).toEqual([])
    expect(h.watches).toEqual([])
    expect(h.logs).toContainEqual(expect.objectContaining({ event: 'antigravity.desktop.chinese.skipped', detail: expect.objectContaining({ reason: 'no-port' }) }))
  })

  it('sends nothing when it cannot tell which process it started', async () => {
    const h = chineseHarness({ overrides: { launchProcess: async () => null } })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.watches).toEqual([])
    expect(h.logs).toContainEqual(expect.objectContaining({ event: 'antigravity.desktop.chinese.skipped', detail: { reason: 'no-process-id' } }))
  })

  it('leaves the app in English without a word list, as before', async () => {
    const h = chineseHarness({ overrides: { desktopChinesePackPath: undefined } })
    await h.service.openDesktop(resolveKey)
    expect(h.launches[0].argv).toEqual([])
    expect(h.pickDebugPort).not.toHaveBeenCalled()
    expect(h.watches).toEqual([])
  })

})

// yoyo 12-04「反重力Windows中文」：Windows 上星芒直接起 Antigravity.exe，带同样的本机调试口，口归谁问 netstat。
describe('createAntigravityService opening the desktop app in Chinese on Windows', () => {
  const packPath = resolveBundledAntigravityChinesePackPath(process.cwd())

  function windowsChineseHarness(options: HarnessOptions = {}) {
    const watches: Array<{ options: AntigravityDesktopChineseOptions, stop: ReturnType<typeof vi.fn> }> = []
    const pickDebugPort = vi.fn(async () => 41234)
    const isDebugPortOpen = vi.fn(async () => true)
    const watchDesktopChinese = vi.fn((watchOptions: AntigravityDesktopChineseOptions): AntigravityDesktopChineseWatch => {
      const stop = vi.fn()
      watches.push({ options: watchOptions, stop })
      return { settled: new Promise(() => undefined), stop }
    })
    const harnessOptions: HarnessOptions = {
      files: [windowsDesktop], ...options,
      overrides: { desktopChinesePackPath: packPath, pickDebugPort, watchDesktopChinese, isDebugPortOpen, ...options.overrides },
    }
    const h = harness(harnessOptions)
    // The process probe reads this on every call.
    function setRunning(entries: WindowsProcessEntry[]): void {
      harnessOptions.runningWindows = entries
    }
    return Object.assign(h, { watches, pickDebugPort, isDebugPortOpen, setRunning })
  }

  it('releases only the watch owned by the exiting desktop process, including on app shutdown', async () => {
    const exits: Array<() => void> = []
    const h = windowsChineseHarness({ overrides: {
      launchProcess: async (_plan, onExit) => { exits.push(onExit); return 4242 },
    } })
    await h.service.openDesktop(resolveKey)
    await h.service.openDesktop(resolveKey)
    expect(h.watches[0].stop).toHaveBeenCalledOnce()
    exits[0]()
    expect(h.watches[1].stop).not.toHaveBeenCalled()
    exits[1]()
    expect(h.watches[1].stop).toHaveBeenCalledOnce()
    await h.service.openDesktop(resolveKey)
    h.service.dispose()
    h.service.dispose()
    exits[2]()
    expect(h.watches[2].stop).toHaveBeenCalledOnce()
  })

  it('does not start polling after the new desktop process hands off and exits before spawn resolves', async () => {
    const h = windowsChineseHarness({ overrides: {
      launchProcess: async (_plan, onExit) => { onExit(); return 4242 },
    } })
    await h.service.openDesktop(resolveKey)
    expect(h.watches).toHaveLength(0)
  })

  it('starts the app itself with a loopback debugging port and watches the process it started', async () => {
    const h = windowsChineseHarness({
      netstat: [
        '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100',
        '  TCP    127.0.0.1:41234        0.0.0.0:0              LISTENING       4242',
      ].join('\r\n'),
    })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches).toEqual([expect.objectContaining({ executable: windowsDesktop, argv: ['--remote-debugging-port=41234'], windowsHide: false })])
    expect(h.launches[0].env).toEqual(expect.objectContaining(writtenEnvironment))
    expect(h.watches).toHaveLength(1)
    const watched = h.watches[0].options
    expect(watched).toEqual(expect.objectContaining({ port: 41234, processId: 4242 }))
    expect(watched.injection).toContain('"depth":"deep"')
    expect(h.launches[0].argv.join(' ')).not.toContain(managedKey.key)
    expect(watched.injection).not.toContain(managedKey.key)
    expect(h.logs).toContainEqual(expect.objectContaining({ event: 'antigravity.desktop.opened', detail: expect.objectContaining({ chinese: true }) }))

    // Each round first asks whether anyone listens at all, then netstat says who.
    expect(watched.portOpen).toBe(h.isDebugPortOpen)
    await expect(watched.resolveListeners(41234)).resolves.toEqual([{ processId: 4242, address: '127.0.0.1:41234' }])
    const lookup = h.commands.find((entry) => entry.spec.executable === windowsNetstat)
    expect(lookup?.spec.argv).toEqual(['-a', '-n', '-o'])
    expect(lookup?.options).toEqual(expect.objectContaining({ trustedOnly: true, windowsHide: true }))
  })

  it('treats a netstat table it cannot read as a failed lookup', async () => {
    const h = windowsChineseHarness({ netstat: '' })
    await h.service.openDesktop(resolveKey)
    await expect(h.watches[0].options.resolveListeners(41234)).rejects.toThrow('看不懂 netstat 列出的监听进程')
  })

  it('opens the app the customer already has open without a port, and leaves its watcher alone', async () => {
    const h = windowsChineseHarness()
    await h.service.openDesktop(resolveKey)
    // Started after the settings this click writes: it is brought forward, not asked to close.
    h.setRunning([windowsProcess(windowsDesktop, Date.now() + 60_000)])
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches).toHaveLength(2)
    expect(h.launches[1].argv).toEqual([])
    expect(h.pickDebugPort).toHaveBeenCalledTimes(1)
    expect(h.watches).toHaveLength(1)
    expect(h.watches[0].stop).not.toHaveBeenCalled()
  })

  it('still asks for a port when it cannot tell whether the app is running', async () => {
    const h = windowsChineseHarness({ runningWindows: 'probe-fails' })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches[0].argv).toEqual(['--remote-debugging-port=41234'])
    expect(h.watches).toHaveLength(1)
  })

  it('stops the previous watcher when it starts the app again', async () => {
    const h = windowsChineseHarness()
    await h.service.openDesktop(resolveKey)
    await h.service.openDesktop(resolveKey)
    expect(h.launches).toHaveLength(2)
    expect(h.watches).toHaveLength(2)
    expect(h.watches[0].stop).toHaveBeenCalledTimes(1)
    expect(h.watches[1].stop).not.toHaveBeenCalled()
  })

  it('opens in English without a port when the word list cannot be read', async () => {
    const h = windowsChineseHarness({ overrides: { desktopChinesePackPath: path.join(os.tmpdir(), 'xingmang-missing-antigravity-zh-CN.json') } })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches[0].argv).toEqual([])
    expect(h.pickDebugPort).not.toHaveBeenCalled()
    expect(h.watches).toEqual([])
  })

  it('sends nothing when it cannot tell which process it started', async () => {
    const h = windowsChineseHarness({ overrides: { launchProcess: async () => null } })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.watches).toEqual([])
    expect(h.logs).toContainEqual(expect.objectContaining({ event: 'antigravity.desktop.chinese.skipped', detail: { reason: 'no-process-id' } }))
  })

  it('opens on the official account with a port but without the relay settings', async () => {
    const h = windowsChineseHarness({ overrides: {
      accountSource: () => 'official',
      env: { LOCALAPPDATA: windowsLocalAppData, PATH: 'C:\\Windows\\System32', ...writtenEnvironment },
    } })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches[0].argv).toEqual(['--remote-debugging-port=41234'])
    expect(Object.keys(h.launches[0].env).filter((name) => name.startsWith('AGY_'))).toEqual([])
    expect(h.watches).toHaveLength(1)
  })
})

// 真的那几步（设置文件、以前那份 gateway.sh、终端启动文件）对一个临时用户目录跑：~/.zprofile 是 dotfiles 的链接
// （复查 A 第 1 轮第 4 条），设置照样写进 Antigravity 自己的设置文件，命令行也照样打得开。
describe.runIf(process.platform !== 'win32')('createAntigravityService with real files in a temporary macOS home', () => {
  const homes: string[] = []

  afterEach(() => {
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
  })

  function realFilesHarness(extra: Partial<AntigravityServiceDependencies> = {}): { h: Harness, home: string, dotfiles: string, onFollowed: ReturnType<typeof vi.fn> } {
    // macOS puts the temp folder behind /var -> /private/var, which the reparse-point guard would refuse.
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-service-')))
    homes.push(home)
    const dotfiles = path.join(home, 'dotfiles-zprofile')
    fs.writeFileSync(dotfiles, 'export A=1\n')
    fs.symlinkSync(dotfiles, path.join(home, '.zprofile'))
    const onFollowed = vi.fn()
    const h = harness({
      platform: 'darwin',
      directories: [macBundle],
      files: [macExecutable, path.posix.join(home, '.local', 'bin', 'agy')],
      overrides: {
        userHome: home,
        env: { HOME: home, PATH: '/usr/bin:/bin' },
        readSettingsFile: readAntigravityConfigFile,
        readSettingsBlocks: undefined,
        writeSettingsFile: writeAntigravityConfigFile,
        clearSettingsFile: undefined,
        readMacosEnvironment: readMacosAntigravityEnvironment,
        clearMacosEnvironment: undefined,
        ensureMacosShellProfile: (options) => ensureMacosAntigravityShellProfile({ ...options, loginShell: '/bin/zsh', env: {} }),
        onFollowed,
        ...extra,
      },
    })
    return { h, home, dotfiles, onFollowed }
  }

  function legacySettingsPath(home: string): string {
    return path.join(home, 'Library', 'Application Support', 'XingMangAI', 'Antigravity', 'gateway.sh')
  }

  it('moves what an older version left in gateway.sh into the config file on the first look, then takes it away', async () => {
    const { h, home, onFollowed } = realFilesHarness()
    fs.mkdirSync(path.dirname(legacySettingsPath(home)), { recursive: true })
    const previousMenu = { ...writtenEnvironment, AGY_LLM_GATEWAY_MODELS: 'gemini-3.8-flash,gemini-4-argon,gemini-4-carbon,gemini-4-hydrogen,gemini-4-neon,gemini-4-neon-max' }
    fs.writeFileSync(legacySettingsPath(home), Object.entries(previousMenu).map(([name, value]) => `export ${name}='${value}'`).join('\n'), { mode: 0o600 })

    // 搬家在后台做，中间有真写盘：等它做完那一下本身，不靠 vi.waitFor 的 1 秒（docs/TEST-BASELINE.md「看落盘的文件，要等写盘本身」）。
    const moved = new Promise<void>((resolve) => { onFollowed.mockImplementation(() => resolve()) })
    await h.service.inspect()
    await moved
    expect(onFollowed).toHaveBeenCalledTimes(1)

    // The menu is taken in today's shape: the four official rows, Neon first (#2288).
    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual(writtenEnvironment)
    expect(fs.existsSync(legacySettingsPath(home))).toBe(false)
    await expect(h.service.inspect()).resolves.toMatchObject({ configured: true })
    expect(h.logs.find((entry) => entry.event === 'antigravity.settings.legacy-retired')?.detail).toEqual({ moved: true, outcome: 'removed' })
    expect(JSON.stringify(h.logs)).not.toContain(managedKey.key)
    expect(fs.readFileSync(path.join(home, 'dotfiles-zprofile'), 'utf8')).toBe('export A=1\n')
  })

  it('follows an account switch in the background', async () => {
    const { h, home, dotfiles } = realFilesHarness({ accountOwner: () => 'solov:7', cachedAccountKeys: async () => [managedKey.key] })
    // 上一个账号打开桌面端时留下的那份。
    const previous = { ...writtenEnvironment, AGY_LLM_GATEWAY_API_KEY: 'sk-previous-account-0123456789' }
    await writeAntigravityConfigFile(previous, { homeDirectory: home })
    h.service.bindFollowKey(resolveKey)

    await h.service.follow('account-changed')

    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual(writtenEnvironment)
    expect(h.logs.find((entry) => entry.event === 'antigravity.settings.followed')?.detail).toEqual(expect.objectContaining({ kind: 'switch-account', outcome: 'written' }))
    expect(h.logs.some((entry) => entry.event === 'antigravity.settings.follow-failed')).toBe(false)
    expect(fs.lstatSync(path.join(home, '.zprofile')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(dotfiles, 'utf8')).toBe('export A=1\n')
  })

  it('opens the desktop app with its settings, leaving the link and its target alone', async () => {
    const { h, home, dotfiles } = realFilesHarness()
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })

    expect(h.launches).toHaveLength(1)
    expect(h.launches[0].env).toEqual(expect.objectContaining(writtenEnvironment))
    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual(writtenEnvironment)
    expect(fs.lstatSync(path.join(home, '.zprofile')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(dotfiles, 'utf8')).toBe('export A=1\n')
    expect(JSON.stringify(h.logs)).not.toContain(managedKey.key)
  })

  it('finishes a desktop install without a settings error and counts the settings as written', async () => {
    const { h } = realFilesHarness()
    await expect(h.service.install('desktop', resolveKey)).resolves.toEqual({
      status: { supported: true, cliInstalled: true, desktopInstalled: true, configured: true },
    })
  })

  it('opens the command line too, since agy reads its own config file, and only logs the startup file it could not write', async () => {
    const { h, home, dotfiles } = realFilesHarness()
    await h.service.openCli(macWorkspace, resolveKey)
    expect(h.macTerminals).toHaveLength(1)
    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual(writtenEnvironment)
    expect(fs.readFileSync(dotfiles, 'utf8')).toBe('export A=1\n')
    const skipped = h.logs.find((entry) => entry.event === 'antigravity.settings.profile-skipped')
    expect(skipped).toEqual(expect.objectContaining({ level: 'warn', detail: expect.objectContaining({ file: '~/.zprofile' }) }))

    await expect(h.service.install('cli', resolveKey)).resolves.toEqual({
      status: { supported: true, cliInstalled: true, desktopInstalled: true, configured: true },
    })
  })

  it('switches back to the official account by taking only its own blocks out of the config file', async () => {
    let source: AccountSourceTarget = 'account'
    const { h, home } = realFilesHarness({ accountSource: () => source, saveAccountSource: async (next) => { source = next } })
    const configPath = path.join(home, '.gemini', 'config', 'config.json')
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify({ userSettings: { theme: 'dark' } }))
    await h.service.openDesktop(resolveKey)
    await h.service.switchSource('official', resolveKey)
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({ userSettings: { theme: 'dark' } })
  })

  it('backs up a gateway the customer set up before taking it over, and puts it back on the switch to the official account', async () => {
    let source: AccountSourceTarget = 'account'
    const dataDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-data-')))
    homes.push(dataDirectory)
    const backupPath = path.join(dataDirectory, 'antigravity-external-gateway.json')
    const { h, home } = realFilesHarness({ accountSource: () => source, saveAccountSource: async (next) => { source = next }, externalGatewayBackupPath: backupPath })
    const configPath = path.join(home, '.gemini', 'config', 'config.json')
    const theirs = {
      gateway: { enabled: true, url: 'https://gateway.example.com', apiKey: 'their-own-key', wireProtocol: 'genai', customHeaders: { 'x-team': 'a' } },
      models: { defaultModelId: 'their-model', list: [{ modelId: 'their-model' }] },
    }
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify({ userSettings: { theme: 'dark' }, ...theirs }))

    // Opening still uses the current account, as before; the customer's two blocks are kept aside first.
    await h.service.openDesktop(resolveKey)
    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual(writtenEnvironment)
    expect(JSON.parse(fs.readFileSync(backupPath, 'utf8')).blocks).toEqual(theirs)
    expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600)
    // A second write of its own settings does not replace what was kept aside.
    await h.service.configure(resolveKey)
    expect(JSON.parse(fs.readFileSync(backupPath, 'utf8')).blocks).toEqual(theirs)

    const result = await h.service.switchSource('official', resolveKey)
    expect(result.message).toBe('已恢复 Antigravity 原来的外部配置。请完全退出命令行和桌面端后从系统重新打开。')
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({ userSettings: { theme: 'dark' }, ...theirs })
    expect(fs.existsSync(backupPath)).toBe(false)
    expect(JSON.stringify(h.logs)).not.toContain('their-own-key')

    // Nothing kept aside any more: the next switch back is the usual one.
    source = 'account'
    await h.service.configure(resolveKey)
    expect(JSON.parse(fs.readFileSync(backupPath, 'utf8')).blocks).toEqual(theirs)
  })
})

describe('createAntigravityService keeping a gateway the customer set up', () => {
  const backupPath = '/data/antigravity-external-gateway.json'
  const theirs = {
    gateway: { enabled: true, url: 'https://gateway.example.com', apiKey: 'their-own-key', wireProtocol: 'genai' },
    models: { list: [{ modelId: 'their-model' }] },
  }
  const ours = {
    gateway: { enabled: true, url: writtenEnvironment.AGY_LLM_GATEWAY_URL, apiKey: writtenEnvironment.AGY_LLM_GATEWAY_API_KEY, wireProtocol: 'genai' },
    models: { list: [{ modelId: 'gemini-4-neon' }] },
  }

  function backupHarness(options: { blocks?: Record<string, unknown>, backup?: Record<string, unknown> | null, source?: AccountSourceTarget, restore?: 'restored' | 'skipped' | 'fails', backupFails?: 'read' | 'write', stored?: AntigravityEnvironmentValues } = {}) {
    let source: AccountSourceTarget = options.source ?? 'account'
    let backup = options.backup ?? null
    let stored = options.stored ?? writtenEnvironment
    const order: string[] = []
    const saved: AccountSourceTarget[] = []
    const restored: unknown[] = []
    const h = harness({
      files: [windowsDesktop],
      stored,
      overrides: {
        externalGatewayBackupPath: backupPath,
        readSettingsFile: async () => stored,
        clearSettingsFile: async (_fileOptions, isManaged) => {
          if (!isManaged(stored)) return 'unchanged'
          stored = {}
          return 'removed'
        },
        accountSource: () => source,
        saveAccountSource: async (next) => { saved.push(next); source = next },
        readSettingsBlocks: async () => options.blocks ?? {},
        writeSettingsFile: async (environment) => { order.push('write'); h.writes.push(environment); return 'written' },
        readGatewayBackup: async (filePath) => {
          expect(filePath).toBe(backupPath)
          if (options.backupFails === 'read') throw new Error('Antigravity 原来的外部配置必须是单链接普通文件')
          return backup
        },
        writeGatewayBackup: async (filePath, blocks) => {
          expect(filePath).toBe(backupPath)
          if (options.backupFails === 'write') throw new Error('Antigravity 原来的外部配置写入被系统占用，请稍后重试')
          order.push('backup')
          backup = blocks as Record<string, unknown>
        },
        removeGatewayBackup: async () => { order.push('remove'); backup = null },
        restoreSettingsBlocks: async (_fileOptions, blocks) => {
          if (options.restore === 'fails') throw new Error('Antigravity 的设置写入被系统占用，请稍后重试')
          restored.push(blocks)
          if (options.restore === 'skipped') return 'skipped'
          stored = antigravityConfigGatewayValues({ ...blocks })
          return 'restored'
        },
      },
    })
    return Object.assign(h, { order, saved, restored, backup: () => backup, source: () => source })
  }

  it('keeps the customer\'s two blocks aside before writing the current account over them', async () => {
    const h = backupHarness({ blocks: { ...theirs } })
    await h.service.configure(resolveKey)
    expect(h.order).toEqual(['backup', 'write'])
    expect(h.backup()).toEqual(theirs)
    expect(h.logs.find((entry) => entry.event === 'antigravity.settings.external-backed-up')?.detail).toEqual({ blocks: ['gateway', 'models'] })
    expect(JSON.stringify(h.logs)).not.toContain('their-own-key')
  })

  it('also keeps a turned-off gateway, or a model list on its own', async () => {
    for (const blocks of [{ gateway: { ...theirs.gateway, enabled: false } }, { models: theirs.models }, { gateway: { ...ours.gateway, enabled: false } }]) {
      const h = backupHarness({ blocks })
      await h.service.configure(resolveKey)
      expect(h.backup()).toEqual(blocks)
    }
  })

  it('keeps nothing aside when the file holds its own settings or nothing, and leaves an earlier backup alone', async () => {
    for (const blocks of [ours, {}]) {
      const h = backupHarness({ blocks, backup: theirs })
      await h.service.configure(resolveKey)
      expect(h.order).toEqual(['write'])
      expect(h.backup()).toEqual(theirs)
    }
  })

  it('writes nothing when the backup cannot be saved', async () => {
    const h = backupHarness({ blocks: { ...theirs }, backupFails: 'write' })
    await expect(h.service.configure(resolveKey)).rejects.toThrow('写入被系统占用')
    expect(h.writes).toEqual([])
  })

  it('puts the customer\'s blocks back on the switch to the official account, says so, and drops the backup', async () => {
    const h = backupHarness({ backup: theirs })
    const result = await h.service.switchSource('official', resolveKey)
    expect(h.restored).toEqual([theirs])
    expect(h.backup()).toBeNull()
    expect(result).toEqual({
      status: { supported: true, cliInstalled: false, desktopInstalled: true, configured: false, external: true },
      message: '已恢复 Antigravity 原来的外部配置。请完全退出命令行和桌面端后从系统重新打开。',
    })
  })

  it('drops the backup without putting it back when the customer has set up something else since', async () => {
    const h = backupHarness({ backup: theirs, restore: 'skipped', stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://gateway.example.net' } })
    const result = await h.service.switchSource('official', resolveKey)
    expect(h.backup()).toBeNull()
    expect(result).toMatchObject({ status: { external: true }, message: externalInUse })
  })

  it('keeps the backup and the earlier choice when it cannot put the blocks back, so the next switch tries again', async () => {
    const h = backupHarness({ backup: theirs, restore: 'fails' })
    await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('写入被系统占用')
    expect(h.backup()).toEqual(theirs)
    expect(h.saved).toEqual(['official', 'account'])
  })

  it('switches back as usual when the backup cannot be read', async () => {
    const h = backupHarness({ backup: theirs, backupFails: 'read' })
    const result = await h.service.switchSource('official', resolveKey)
    expect(result.message).toContain('已切回官方账号')
    expect(h.restored).toEqual([])
    expect(h.logs.map((entry) => entry.event)).toContain('antigravity.settings.external-backup-unreadable')
  })

  it('puts the blocks back when opening on the official account, if an earlier switch could not', async () => {
    const h = backupHarness({ backup: theirs, source: 'official', stored: {} })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.restored).toEqual([theirs])
    expect(h.writes).toEqual([])
  })
})

describe('createAntigravityService openCli', () => {
  it('verifies agy, then opens PowerShell in the folder with this write\'s settings', async () => {
    const h = harness({ files: [windowsCli] })
    await h.service.openCli(windowsWorkspace, resolveKey)
    expect(h.queueKeys).toEqual([antigravityCliLaunchQueueKey(windowsWorkspace, 'win32')])
    expect(h.verifiedCli).toEqual([windowsCli])
    expect(h.windowsTerminals).toHaveLength(1)
    expect(h.windowsTerminals[0]).toEqual(expect.objectContaining({ executable: windowsCli, argv: [], workspace: windowsWorkspace, title: 'Antigravity 命令行 · 星芒AI' }))
    expect(h.windowsTerminals[0].env).toEqual(expect.objectContaining({ ...writtenEnvironment, TERM: 'xterm-256color' }))
  })

  it('refuses an agy that is not Google\'s before writing settings', async () => {
    const h = harness({ files: [windowsCli], overrides: { verifyWindowsCli: async () => { throw new Error('签名发布者不一致') } } })
    await expect(h.service.openCli(windowsWorkspace, resolveKey)).rejects.toThrow('不是 Google 官方签名版本，星芒不会打开它')
    expect(h.writes).toEqual([])
    expect(h.windowsTerminals).toEqual([])
  })

  it('says agy is missing', async () => {
    const h = harness()
    await expect(h.service.openCli(windowsWorkspace, resolveKey)).rejects.toThrow('未检测到 Antigravity 命令行，请先安装')
  })

  it('checks the folder before queueing', async () => {
    const h = harness({ files: [windowsCli], overrides: { assertWorkspace: () => { throw new Error('项目文件夹不存在，请重新选择') } } })
    await expect(h.service.openCli(windowsWorkspace, resolveKey)).rejects.toThrow('项目文件夹不存在')
    expect(h.queueKeys).toEqual([])
  })

  it('leaves the key out of the Mac launcher, since agy reads its own config file, and puts agy on the PATH of new terminals', async () => {
    const h = harness({ platform: 'darwin', architecture: 'x64', files: [macCli] })
    await h.service.openCli(macWorkspace, resolveKey)
    expect(h.verifiedCli).toEqual([macCli])
    expect(h.writes).toEqual([writtenEnvironment])
    expect(h.profiles).toBe(1)
    expect(h.macTerminals).toHaveLength(1)
    expect(h.macTerminals[0]).toEqual(expect.objectContaining({ executable: macCli, argv: [], workspace: macWorkspace }))
    expect(JSON.stringify(h.macTerminals[0].env)).not.toContain(managedKey.key)
  })
})

describe('planAntigravityFollow', () => {
  const previousKey = 'sk-previous-account-0123456789'
  const onPrimary = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' }

  it('leaves settings alone that the app did not write', () => {
    const foreign = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://gateway.example.com' }
    expect(planAntigravityFollow(foreign, { gatewayBaseUrl, routeSettled: true, accountKeys: [managedKey.key] })).toEqual({ action: 'keep', reason: 'not-managed' })
    expect(planAntigravityFollow({}, { gatewayBaseUrl, routeSettled: true, accountKeys: [] })).toEqual({ action: 'keep', reason: 'not-managed' })
  })

  it('keeps settings that already are this account\'s on this line', () => {
    expect(planAntigravityFollow(writtenEnvironment, { gatewayBaseUrl, routeSettled: true, accountKeys: [managedKey.key] })).toEqual({ action: 'keep', reason: 'current' })
  })

  it('switches a key left from the previous account on the same site, line unchanged', () => {
    const stale = { ...writtenEnvironment, AGY_LLM_GATEWAY_API_KEY: previousKey }
    expect(planAntigravityFollow(stale, { gatewayBaseUrl, routeSettled: true, accountKeys: [managedKey.key] })).toEqual({
      action: 'switch-account', from: { site: 'solov', line: 'direct' }, to: { site: 'solov', line: 'direct' },
    })
    // 当前账号还没签过 Gemini 那把：一样要换。
    expect(planAntigravityFollow(stale, { gatewayBaseUrl, routeSettled: true, accountKeys: [] })).toMatchObject({ action: 'switch-account' })
  })

  it('leaves another site alone even when the account cache is available', () => {
    const history = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://api.solov.cc', AGY_LLM_GATEWAY_API_KEY: previousKey }
    for (const accountKeys of [[managedKey.key], [previousKey], []]) {
      expect(planAntigravityFollow(history, { gatewayBaseUrl, routeSettled: true, accountKeys })).toEqual({ action: 'keep', reason: 'not-managed' })
    }
  })

  it('moves only the address when the key is this account\'s and the line changed, keeping key and menu', () => {
    const plan = planAntigravityFollow(onPrimary, { gatewayBaseUrl, routeSettled: true, accountKeys: [managedKey.key] })
    expect(plan).toEqual({ action: 'move-route', environment: writtenEnvironment, from: { site: 'solov', line: 'primary' }, to: { site: 'solov', line: 'direct' } })
  })

  it('does not move to a line that is not settled yet', () => {
    expect(planAntigravityFollow(onPrimary, { gatewayBaseUrl, routeSettled: false, accountKeys: [managedKey.key] })).toEqual({ action: 'keep', reason: 'route-unsettled' })
  })

  it('without the account cache, moves lines on one site but never crosses sites', () => {
    expect(planAntigravityFollow(onPrimary, { gatewayBaseUrl, routeSettled: true, accountKeys: undefined })).toMatchObject({ action: 'move-route' })
    const history = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://api.solov.cc' }
    expect(planAntigravityFollow(history, { gatewayBaseUrl, routeSettled: true, accountKeys: undefined })).toEqual({ action: 'keep', reason: 'unknown-account' })
  })

  it('takes a fresh menu when the stored one is broken', () => {
    const broken = { ...onPrimary, AGY_LLM_GATEWAY_MODELS: ',,' }
    expect(planAntigravityFollow(broken, { gatewayBaseUrl, routeSettled: true, accountKeys: [managedKey.key] })).toMatchObject({ action: 'switch-account' })
  })

  it('never touches a gateway it does not recognize, and a move never changes the key, with random inputs', () => {
    fc.assert(fc.property(
      fc.record({
        url: fc.oneof(fc.webUrl(), fc.constantFrom('https://xm.solov.cc', 'https://xm-direct.solov.cc', 'https://api.solov.cc', 'https://xm.solov.cc.evil.com')),
        key: fc.stringMatching(/^[A-Za-z0-9-]{8,40}$/),
        models: fc.array(fc.stringMatching(/^[a-z0-9.-]{1,20}$/), { maxLength: 5 }),
        accountKeys: fc.option(fc.array(fc.stringMatching(/^[A-Za-z0-9-]{8,40}$/), { maxLength: 2 }), { nil: undefined }),
        settled: fc.boolean(),
      }),
      ({ url, key, models, accountKeys, settled }) => {
        const values = { AGY_LLM_GATEWAY_URL: url, AGY_LLM_GATEWAY_API_KEY: key, AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai', AGY_LLM_GATEWAY_MODELS: models.join(',') }
        const plan = planAntigravityFollow(values, { gatewayBaseUrl, routeSettled: settled, accountKeys })
        const line = antigravityEnvironmentLine(values)
        if (!line) expect(plan).toEqual({ action: 'keep', reason: 'not-managed' })
        if (line?.site === 'solov-api') expect(plan.action).toBe('keep')
        if (plan.action === 'move-route') {
          expect(plan.environment.AGY_LLM_GATEWAY_API_KEY).toBe(key)
          expect(plan.environment.AGY_LLM_GATEWAY_URL).toBe(gatewayBaseUrl)
          expect(plan.from.site).toBe(plan.to.site)
          expect(settled).toBe(true)
        }
        // 密钥是当前账号的那把、地址也对：什么都不做。
        if (accountKeys?.includes(key) && url === gatewayBaseUrl && antigravityEnvironmentLine(values)) expect(plan.action).toBe('keep')
      },
    ))
  })
})

describe('createAntigravityService follow', () => {
  const previousKey = 'sk-previous-account-0123456789'
  const previousEnvironment = { ...writtenEnvironment, AGY_LLM_GATEWAY_API_KEY: previousKey }

  interface FollowHarnessOptions extends HarnessOptions {
    owner?: () => string | null
    accountKeys?: () => Promise<readonly string[]>
    routeSettled?: boolean
    bind?: boolean
  }

  function followHarness(options: FollowHarnessOptions = {}) {
    const onFollowed = vi.fn()
    const readSettingsFile = vi.fn(async () => {
      if (options.readFails) throw new Error('无法读取 Antigravity 的设置')
      return options.stored ?? {}
    })
    const h = harness({
      files: [windowsCli, windowsDesktop],
      ...options,
      overrides: {
        readSettingsFile,
        readSettingsBlocks: async () => {
          const values = await readSettingsFile()
          if (!Object.keys(values).length) return {}
          assertCompleteAntigravityEnvironment(values)
          return buildAntigravityConfigBlocks(values)
        },
        accountOwner: options.owner ?? (() => 'solov:7'),
        cachedAccountKeys: options.accountKeys ?? (async () => [managedKey.key]),
        gatewayRouteSettled: () => options.routeSettled ?? true,
        onFollowed,
        ...options.overrides,
      },
    })
    const resolver = vi.fn(resolveKey)
    if (options.bind !== false) h.service.bindFollowKey(resolver)
    return { ...h, onFollowed, resolver, readSettingsFile }
  }

  describe('account confirmation in the agents UI', () => {
    function protectedHarness(options: FollowHarnessOptions = {}) {
      return followHarness({
        stored: previousEnvironment,
        ...options,
        overrides: {
          preserveAccount: true,
          cachedOtherAccountKeys: async () => [previousKey],
          saveAccountSource: async () => undefined,
          ...options.overrides,
        },
      })
    }

    it('preserves the other account after sign-in and on a route change, even before the route settles', async () => {
      for (const routeSettled of [true, false]) {
        const h = protectedHarness({ routeSettled, stored: { ...previousEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' } })
        await h.service.follow('account-changed')
        await h.service.follow('route-changed')
        expect(h.resolver).not.toHaveBeenCalled()
        expect(h.writes).toEqual([])
        expect(h.onFollowed).not.toHaveBeenCalled()
        const status = await h.service.inspect()
        expect(status).toEqual({ supported: true, cliInstalled: true, desktopInstalled: true, configured: false, usesAnotherAccount: true })
        const fingerprint = antigravityLaunchFingerprint(status)
        expect(fingerprint).toMatch(/^[0-9a-f]{64}$/)
        expect(antigravityLaunchFingerprint({ ...status })).toBeUndefined()
        expect(JSON.stringify([status, h.logs])).not.toContain(previousKey)
        expect(JSON.stringify([status, h.logs])).not.toContain(fingerprint)
      }
    })

    it('does not provision or rewrite either install, desktop or CLI on keeping the old account', async () => {
      const h = protectedHarness()
      for (const target of ['cli', 'desktop'] as const) {
        const result = await h.service.install(target, h.resolver)
        expect(result.configureError).toBeUndefined()
        expect(result.status.usesAnotherAccount).toBe(true)
      }
      const fingerprint = antigravityEnvironmentFingerprint(previousEnvironment)
      await h.service.openCli(windowsWorkspace, h.resolver, undefined, fingerprint)
      await expect(h.service.openDesktop(h.resolver, undefined, fingerprint)).resolves.toEqual({ opened: true })
      expect(h.windowsTerminals).toHaveLength(1)
      expect(h.launches).toHaveLength(1)
      expect(h.resolver).not.toHaveBeenCalled()
      expect(h.writes).toEqual([])
      expect(JSON.stringify([h.windowsTerminals, h.launches, h.logs])).not.toContain(managedKey.key)
    })

    it('keeps the old config for a Mac CLI and desktop launch without putting a key in terminal arguments', async () => {
      const h = protectedHarness({ platform: 'darwin', files: [macCli, macExecutable], directories: [macBundle] })
      const fingerprint = antigravityEnvironmentFingerprint(previousEnvironment)
      await h.service.openCli(macWorkspace, h.resolver, undefined, fingerprint)
      await expect(h.service.openDesktop(h.resolver, undefined, fingerprint)).resolves.toEqual({ opened: true })
      expect(h.resolver).not.toHaveBeenCalled()
      expect(h.writes).toEqual([])
      expect(h.macTerminals).toHaveLength(1)
      expect(JSON.stringify(h.macTerminals)).not.toContain(previousKey)
    })

    describe.each([
      ['xm', 'https://xm.solov.cc'],
      ['api', 'https://api-direct.solov.cc'],
    ] as const)('confirmed launches in the %s package', (packageSite, url) => {
      const kept = { ...previousEnvironment, AGY_LLM_GATEWAY_URL: url, AGY_LLM_GATEWAY_MODELS: 'gemini-4-carbon,gemini-4-neon' }

      it.each(['win32', 'darwin'] as const)('prevents inherited gateway overrides in both %s launchers', async (platform) => {
        const mac = platform === 'darwin'
        const h = protectedHarness({
          platform, stored: kept, files: mac ? [macCli, macExecutable] : [windowsCli, windowsDesktop], directories: [macBundle],
          overrides: { packageSite, gatewayBaseUrl: () => url },
        })
        Object.assign(h.deps.env, { AGY_LLM_GATEWAY_URL: 'https://gateway.example.org', agy_llm_gateway_api_key: 'inherited' })
        const fingerprint = antigravityLaunchFingerprint(await h.service.inspect())
        expect(fingerprint).toBe(antigravityEnvironmentFingerprint(kept))
        await h.service.openCli(mac ? macWorkspace : windowsWorkspace, h.resolver, undefined, fingerprint)
        await expect(h.service.openDesktop(h.resolver, undefined, fingerprint)).resolves.toEqual({ opened: true })
        for (const plan of [...h.launches, ...h.windowsTerminals]) {
          expect(antigravityGatewayVariableNames.every(name => plan.env?.[name] === kept[name])).toBe(true)
          expect(plan.env?.agy_llm_gateway_api_key).toBeUndefined()
          expect(JSON.stringify(plan.argv)).not.toContain(previousKey)
        }
        if (mac) {
          const script = buildMacosTerminalScript({ ...h.macTerminals[0], launcherPath: '/tmp/launch.zsh' })
          expect(script).toContain(`unset ${antigravityGatewayVariableNames.join(' ')}`)
          expect(script).not.toContain(previousKey)
          expect(script).not.toContain('gateway.example.org')
        }
        expect(JSON.stringify(h.logs)).not.toContain(previousKey)
        expect(h.resolver).not.toHaveBeenCalled()
        expect(h.writes).toEqual([])
      })

      it('refuses an incomplete local legacy gateway before either launch', async () => {
        const h = protectedHarness({
          stored: {}, legacy: { AGY_LLM_GATEWAY_URL: url },
          overrides: { packageSite, gatewayBaseUrl: () => url },
        })
        expect(await h.service.inspect()).toMatchObject({ configured: false, accountUnverified: true })
        await expect(h.service.openCli(windowsWorkspace, h.resolver)).rejects.toThrow('以前的设置归属')
        await expect(h.service.openDesktop(h.resolver)).rejects.toThrow('以前的设置归属')
        expect(h.resolver).not.toHaveBeenCalled()
        expect(h.legacyClears).toEqual([])
        expect(h.writes).toEqual([])
      })

      it.each(['unknown', 'unreadable', 'extra fields', 'no account'])('stops before launching an unverified local relay (%s)', async (reason) => {
        const blocks = buildAntigravityConfigBlocks(kept)
        if (reason === 'extra fields') blocks.gateway.customHeaders = {}
        const h = protectedHarness({ overrides: {
          packageSite, gatewayBaseUrl: () => url,
          accountOwner: () => reason === 'no account' ? null : 'owner',
          cachedOtherAccountKeys: async () => reason === 'unknown' ? [] : [previousKey],
          readSettingsBlocks: async () => {
            if (reason === 'unreadable') throw new Error('无法读取 Antigravity 的设置')
            return blocks
          },
        } })
        const status = await h.service.inspect()
        expect(status).toMatchObject({ configured: false, accountUnverified: true })
        expect(antigravityLaunchFingerprint(status)).toBeUndefined()
        await expect(h.service.openCli(windowsWorkspace, h.resolver)).rejects.toThrow(/账号|无法读取/)
        await expect(h.service.openDesktop(h.resolver)).rejects.toThrow(/账号|无法读取/)
        expect(h.windowsTerminals).toEqual([])
        expect(h.launches).toEqual([])
        expect(h.resolver).not.toHaveBeenCalled()
        expect(h.writes).toEqual([])
      })
    })

    it('checks legacy settings again after a temporary read failure instead of blocking the next confirmed launch', async () => {
      const read = vi.fn(async () => ({})).mockRejectedValueOnce(new Error('暂时读不出来'))
      const h = protectedHarness({ overrides: { hasWindowsEnvironment: async () => true, readWindowsEnvironment: read } })
      expect(await h.service.inspect()).toMatchObject({ accountUnverified: true })
      const current = await h.service.inspect()
      expect(current.usesAnotherAccount).toBe(true)
      const fingerprint = antigravityLaunchFingerprint(current)
      await h.service.openCli(windowsWorkspace, h.resolver, undefined, fingerprint)
      expect(h.windowsTerminals).toHaveLength(1)
      expect(read).toHaveBeenCalledTimes(2)
      expect(h.writes).toEqual([])
    })

    it('rejects sign-in changes during the process probe even if both accounts know the same previous key', async () => {
      let owner = 'first'
      const h = protectedHarness({ owner: () => owner, overrides: {
        runCommand: async (spec) => {
          owner = 'second'
          return commandResult(spec, '[]')
        },
      } })
      const fingerprint = antigravityLaunchFingerprint(await h.service.inspect())
      await expect(h.service.openDesktop(h.resolver, undefined, fingerprint)).rejects.toThrow(staleAccountMessage)
      expect(h.launches).toEqual([])
      expect(h.writes).toEqual([])
    })

    it('refuses to hand a kept launch to an unverified running desktop', async () => {
      for (const runningWindows of [[windowsDesktop], 'probe-fails'] as const) {
        const h = protectedHarness({ runningWindows: typeof runningWindows === 'string' ? runningWindows : [...runningWindows] })
        const fingerprint = antigravityLaunchFingerprint(await h.service.inspect())
        await expect(h.service.openDesktop(h.resolver, undefined, fingerprint)).resolves.toEqual({ opened: false, closeFirst: true })
        expect(h.launches).toEqual([])
      }
    })

    it('requires positive evidence of another account and never overwrites an unverified relay', async () => {
      for (const overrides of [
        { cachedOtherAccountKeys: async () => [] },
        { accountOwner: () => null },
        { cachedAccountKeys: undefined },
        { cachedAccountKeys: async () => { throw new Error('缓存不可用') } },
      ]) {
        const h = protectedHarness({ overrides })
        await h.service.follow('account-changed')
        await h.service.install('cli', h.resolver)
        expect((await h.service.inspect()).usesAnotherAccount).toBeUndefined()
        expect(h.resolver).not.toHaveBeenCalled()
        expect(h.writes).toEqual([])
      }
    })

    it('still follows the current account across routes and waits for a settled route', async () => {
      for (const routeSettled of [true, false]) {
        const h = protectedHarness({ stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' }, routeSettled })
        await h.service.follow('account-changed')
        expect(h.writes).toEqual(routeSettled ? [writtenEnvironment] : [])
        expect(h.resolver).not.toHaveBeenCalled()
        expect((await h.service.inspect()).usesAnotherAccount).toBeUndefined()
      }
    })

    it('stops a queued launch if the accepted settings have changed, including to another known account', async () => {
      const h = protectedHarness()
      const fingerprint = antigravityEnvironmentFingerprint({ ...previousEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' })
      await expect(h.service.openCli(windowsWorkspace, h.resolver, undefined, fingerprint)).rejects.toThrow('变化')
      await expect(h.service.openDesktop(h.resolver, undefined, fingerprint)).rejects.toThrow('变化')
      await expect(h.service.openDesktop(h.resolver)).rejects.toThrow('变化')
      expect(h.resolver).not.toHaveBeenCalled()
      expect(h.writes).toEqual([])
      expect(h.windowsTerminals).toEqual([])
      expect(h.launches).toEqual([])
    })

    it('keeps customer settings and the other package without claiming they belong to another account', async () => {
      for (const url of ['https://api.solov.cc', 'https://gateway.example.org']) {
        const h = protectedHarness({ stored: { ...previousEnvironment, AGY_LLM_GATEWAY_URL: url } })
        await h.service.follow('route-changed')
        await h.service.install('desktop', h.resolver)
        await expect(h.service.openDesktop(h.resolver)).resolves.toEqual({ opened: true })
        expect((await h.service.inspect()).usesAnotherAccount).toBeUndefined()
        expect(h.resolver).not.toHaveBeenCalled()
        expect(h.writes).toEqual([])
      }
    })

    it('rechecks the kept account after the desktop process probe and immediately before launch', async () => {
      let disk = buildAntigravityConfigBlocks(previousEnvironment)
      const h = protectedHarness({ overrides: {
        readSettingsBlocks: async () => disk,
        runCommand: async (spec) => {
          disk = buildAntigravityConfigBlocks(writtenEnvironment)
          return commandResult(spec, '[]')
        },
      } })
      const fingerprint = antigravityEnvironmentFingerprint(previousEnvironment)
      await expect(h.service.openDesktop(h.resolver, undefined, fingerprint)).rejects.toThrow('变化')
      expect(h.launches).toEqual([])
      expect(h.resolver).not.toHaveBeenCalled()
      expect(h.writes).toEqual([])
    })

    it('never auto-replaces a different key on either line with random inputs', async () => {
      await fc.assert(fc.asyncProperty(fc.uuid(), fc.boolean(), fc.boolean(), async (key, primary, known) => {
        const h = protectedHarness({
          stored: { ...previousEnvironment, AGY_LLM_GATEWAY_API_KEY: key, AGY_LLM_GATEWAY_URL: primary ? 'https://xm.solov.cc' : gatewayBaseUrl },
          overrides: { cachedOtherAccountKeys: async () => known ? [key] : [] },
        })
        await h.service.follow('account-changed')
        await h.service.follow('route-changed')
        await h.service.configure(h.resolver)
        expect(h.resolver).not.toHaveBeenCalled()
        expect(h.writes).toEqual([])
      }), { numRuns: 24 })
    })

    it('can still configure a clean installation or reopen the current account', async () => {
      for (const stored of [{}, writtenEnvironment]) {
        const h = protectedHarness({ stored })
        await h.service.openCli(windowsWorkspace, h.resolver)
        expect(h.resolver).toHaveBeenCalledTimes(1)
        expect(h.writes).toEqual([writtenEnvironment])
      }
    })

    it('leaves the old account untouched when the new key cannot be verified before writing', async () => {
      const h = protectedHarness({ accountKeys: async () => [] })
      await expect(h.service.switchSource('account', h.resolver, true)).rejects.toThrow('确认')
      expect(h.writes).toEqual([])
    })

    it('only permits a guarded switch while the previous account still owns the settings', async () => {
      const h = protectedHarness()
      h.deps.readSettingsBlocks = async () => buildAntigravityConfigBlocks(h.writes.at(-1) ?? previousEnvironment)
      const switched = await h.service.switchSource('account', h.resolver, true)
      expect(switched.status.configured).toBe(true)
      expect(h.resolver).toHaveBeenCalledTimes(1)
      expect(h.writes).toEqual([writtenEnvironment])
      const changed = protectedHarness({ stored: writtenEnvironment })
      await expect(changed.service.switchSource('account', changed.resolver, true)).rejects.toThrow('变化')
      expect(changed.resolver).not.toHaveBeenCalled()
      expect(changed.writes).toEqual([])
    })
  })

  it('rewrites settings the previous account left with this account\'s key, then tells the window', async () => {
    const h = followHarness({ stored: previousEnvironment })
    await h.service.follow('account-changed')
    expect(h.resolver).toHaveBeenCalledTimes(1)
    expect(h.writes).toEqual([writtenEnvironment])
    expect(h.onFollowed).toHaveBeenCalledTimes(1)
    const followed = h.logs.find((entry) => entry.event === 'antigravity.settings.followed')
    expect(followed?.detail).toEqual(expect.objectContaining({ reason: 'account-changed', kind: 'switch-account', outcome: 'written' }))
    expect(JSON.stringify(h.logs)).not.toContain(managedKey.key)
    expect(JSON.stringify(h.logs)).not.toContain(previousKey)
    expect(JSON.stringify(h.logs)).not.toContain(gatewayBaseUrl)
  })

  it('moves to the new line without signing anything when the key is already this account\'s', async () => {
    const h = followHarness({ stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' } })
    await h.service.follow('route-changed')
    expect(h.resolver).not.toHaveBeenCalled()
    expect(h.writes).toEqual([writtenEnvironment])
    expect(h.onFollowed).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the settings are current, foreign, or on a line that is not settled yet', async () => {
    for (const options of [
      { stored: writtenEnvironment },
      { stored: { ...previousEnvironment, AGY_LLM_GATEWAY_URL: 'https://gateway.example.com' } },
      { stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' }, routeSettled: false },
    ]) {
      const h = followHarness(options)
      await h.service.follow('account-changed')
      expect(h.resolver).not.toHaveBeenCalled()
      expect(h.writes).toEqual([])
      expect(h.onFollowed).not.toHaveBeenCalled()
    }
  })

  it('does not even read the settings when neither app is installed, nobody is signed in, or the app runs elevated', async () => {
    for (const options of [
      { files: [] },
      { owner: () => null },
      { executionMode: 'trusted-only' as const },
      { platform: 'linux' as const, architecture: 'x64' as const },
    ]) {
      const h = followHarness({ stored: previousEnvironment, ...options })
      await h.service.follow('account-changed')
      expect(h.readSettingsFile).not.toHaveBeenCalled()
      expect(h.writes).toEqual([])
    }
  })

  it('waits for the account hook before signing for a new account, but still moves lines without it', async () => {
    const unbound = followHarness({ stored: previousEnvironment, bind: false })
    await unbound.service.follow('account-changed')
    expect(unbound.writes).toEqual([])
    const moved = followHarness({ stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' }, bind: false })
    await moved.service.follow('route-changed')
    expect(moved.writes).toEqual([writtenEnvironment])
    // 撤了通道以后照样不签。
    const revoked = followHarness({ stored: previousEnvironment })
    revoked.service.bindFollowKey(null)
    await revoked.service.follow('account-changed')
    expect(revoked.resolver).not.toHaveBeenCalled()
    expect(revoked.writes).toEqual([])
  })

  it('writes nothing for an account that changed while the key was being resolved, and only logs why', async () => {
    let owner = 'solov:7'
    const h = followHarness({ stored: previousEnvironment, owner: () => owner })
    h.resolver.mockImplementation(async () => {
      owner = 'solov:8'
      return managedKey
    })
    await expect(h.service.follow('account-changed')).resolves.toBeUndefined()
    expect(h.writes).toEqual([])
    expect(h.onFollowed).not.toHaveBeenCalled()
    expect(h.logs.find((entry) => entry.event === 'antigravity.settings.follow-failed')?.level).toBe('warn')
  })

  it('only logs when the settings cannot be read, the key cannot be signed, or the write fails', async () => {
    const unreadable = followHarness({ stored: previousEnvironment, readFails: true })
    await expect(unreadable.service.follow('account-changed')).resolves.toBeUndefined()
    const unsigned = followHarness({ stored: previousEnvironment })
    unsigned.resolver.mockRejectedValue(new Error('服务暂时不可用'))
    await expect(unsigned.service.follow('account-changed')).resolves.toBeUndefined()
    const unwritten = followHarness({ stored: previousEnvironment, overrides: { writeSettingsFile: async () => { throw new Error('写不进去') } } })
    await expect(unwritten.service.follow('account-changed')).resolves.toBeUndefined()
    for (const h of [unreadable, unsigned, unwritten]) {
      expect(h.logs.map((entry) => entry.event)).toContain('antigravity.settings.follow-failed')
      expect(h.onFollowed).not.toHaveBeenCalled()
    }
  })

  it('treats an unreadable account cache as no key, so the previous account\'s key still gets replaced', async () => {
    const h = followHarness({ stored: previousEnvironment, accountKeys: async () => { throw new Error('缓存坏了') } })
    await h.service.follow('account-changed')
    expect(h.writes).toEqual([writtenEnvironment])
  })

  it('runs one round at a time and looks once more for calls that came in meanwhile', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const h = followHarness({ stored: previousEnvironment })
    h.resolver.mockImplementation(async () => {
      await gate
      return managedKey
    })
    const first = h.service.follow('account-changed')
    const second = h.service.follow('route-changed')
    const third = h.service.follow('route-changed')
    release()
    await Promise.all([first, second, third])
    // 第一轮读一次，跑着时又叫的两次合成一轮再读一次。
    expect(h.readSettingsFile).toHaveBeenCalledTimes(2)
  })

  it('asks to close a Windows app that was running when the settings changed behind its back, until it is closed', async () => {
    const h = followHarness({ stored: previousEnvironment, runningWindows: [windowsDesktop], writeOutcome: 'written' })
    await h.service.follow('account-changed')
    // 点「打开」时设置已经是这一份（unchanged），开着的那一份却早于它；没关掉之前再点也一样。
    h.deps.writeSettingsFile = async () => 'unchanged'
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(h.launches).toEqual([])
  })

  it('opens as usual when the Windows app was not running when the settings changed', async () => {
    const h = followHarness({ stored: previousEnvironment, runningWindows: [], writeOutcome: 'written' })
    await h.service.follow('account-changed')
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
  })

  it('stops asking once the customer has reopened the Windows app themselves after the settings changed', async () => {
    let clock = 1_764_000_000_000
    const running: WindowsProcessEntry[] = [windowsProcess(windowsDesktop, clock - 60_000)]
    const h = followHarness({ stored: previousEnvironment, runningWindows: running, writeOutcome: 'written', overrides: { now: () => clock } })
    await h.service.follow('account-changed')
    h.deps.writeSettingsFile = async () => 'unchanged'
    clock += 1_000
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    // 客户自己关掉、从开始菜单重新打开：资源管理器给的已经是新设置，再点「打开」只把它叫到前面。
    running.splice(0, running.length, windowsProcess(windowsDesktop, clock + 5_000))
    clock += 10_000
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches).toHaveLength(1)
  })

  it('counts the Windows app as older when its main process predates the settings, whatever its helpers say', async () => {
    const clock = 1_764_000_000_000
    const h = followHarness({
      stored: previousEnvironment,
      runningWindows: [windowsProcess(windowsDesktop, clock + 30_000), windowsProcess(windowsDesktop, clock - 1), windowsProcess(windowsDesktop, clock + 31_000)],
      writeOutcome: 'written',
      overrides: { now: () => clock },
    })
    await h.service.follow('account-changed')
    h.deps.writeSettingsFile = async () => 'unchanged'
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
  })

  it('counts a running Windows app whose start time cannot be read as older than the settings', async () => {
    const h = followHarness({ stored: previousEnvironment, runningWindows: [{ path: windowsDesktop, started: '' }], writeOutcome: 'written', overrides: { now: () => 1_764_000_000_000 } })
    await h.service.follow('account-changed')
    h.deps.writeSettingsFile = async () => 'unchanged'
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
  })

  it('does not look for running Windows apps while following in the background', async () => {
    const h = followHarness({ stored: previousEnvironment, runningWindows: [windowsDesktop], writeOutcome: 'written' })
    await h.service.follow('account-changed')
    // 开没开着到点「打开」时再看；后台跟的那一轮不再多起一次 PowerShell。
    expect(h.commands.filter((entry) => entry.spec.executable.endsWith('powershell.exe'))).toEqual([])
  })
})

describe.each([
  ['xm', gatewayBaseUrl, 'https://api.solov.cc'],
  ['api', 'https://api-direct.solov.cc', 'https://xm.solov.cc'],
] as const)('Antigravity settings in the %s package', (packageSite, ownUrl, otherUrl) => {
  const own = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: ownUrl }
  const other = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: otherUrl }
  const blocks = buildAntigravityConfigBlocks(other)
  const homes: string[] = []

  afterEach(() => {
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
  })

  function setup(legacy?: AntigravityEnvironmentValues, activeUrl: string = ownUrl) {
    const userHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-site-')))
    homes.push(userHome)
    const config = antigravityConfigFilePath(userHome)
    const backup = path.join(userHome, 'external.json')
    const resolver = vi.fn(resolveKey)
    let source: AccountSourceTarget = 'account'
    const h = harness({
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      files: [windowsDesktop, macExecutable], directories: [macBundle], legacy,
      overrides: {
        userHome, packageSite,
        gatewayBaseUrl: () => activeUrl,
        accountOwner: () => 'test-owner',
        accountSource: () => source,
        saveAccountSource: async (next) => { source = next },
        cachedAccountKeys: async () => [],
        externalGatewayBackupPath: backup,
        readSettingsFile: readAntigravityConfigFile,
        readSettingsBlocks: undefined,
        writeSettingsFile: writeAntigravityConfigFile,
        clearSettingsFile: undefined,
      },
    })
    h.service.bindFollowKey(resolver)
    function save(content: object) {
      fs.mkdirSync(path.dirname(config), { recursive: true })
      const raw = JSON.stringify({ userSettings: { theme: 'dark' }, ...content }, null, 2)
      fs.writeFileSync(config, raw)
      return raw
    }
    return { ...h, config, backup, resolver, save }
  }

  it('neither moves nor clears legacy values belonging to the other package', async () => {
    const h = setup(other)
    await h.service.inspect()
    await h.service.follow('account-changed')
    await h.service.switchSource('official', h.resolver)
    expect(h.legacyClears).toEqual([])
    expect(fs.existsSync(h.config)).toBe(false)
    expect(h.resolver).not.toHaveBeenCalled()
  })

  it('preserves the other account on disk until the agents UI explicitly switches it', async () => {
    const h = setup()
    const previous = { ...own, AGY_LLM_GATEWAY_API_KEY: 'another-account-key' }
    const raw = h.save(buildAntigravityConfigBlocks(previous))
    h.deps.preserveAccount = true
    h.deps.cachedAccountKeys = async () => [managedKey.key]
    h.deps.cachedOtherAccountKeys = async () => [previous.AGY_LLM_GATEWAY_API_KEY]
    await h.service.follow('account-changed')
    await h.service.follow('route-changed')
    const fingerprint = antigravityLaunchFingerprint(await h.service.inspect())
    expect(fingerprint).toBe(antigravityEnvironmentFingerprint(previous))
    await h.service.openDesktop(h.resolver, undefined, fingerprint)
    expect(h.resolver).not.toHaveBeenCalled()
    expect(fs.readFileSync(h.config, 'utf8')).toBe(raw)
    const switched = await h.service.switchSource('account', h.resolver, true)
    expect(switched.status.configured).toBe(true)
    expect(switched.status.usesAnotherAccount).toBeUndefined()
    expect(JSON.parse(fs.readFileSync(h.config, 'utf8'))).toEqual({
      userSettings: { theme: 'dark' }, ...buildAntigravityConfigBlocks(own),
    })
  })

  it.each(['lost ownership', 'customer edit'])('safely handles a failed verification after a guarded switch (%s)', async (reason) => {
    const h = setup()
    const original = buildAntigravityConfigBlocks({ ...own, AGY_LLM_GATEWAY_API_KEY: 'another-account-key' })
    original.models.labels = ['custom']
    const before = h.save(original)
    h.deps.preserveAccount = true
    let written = false
    h.deps.cachedAccountKeys = async () => written ? [] : [managedKey.key]
    h.deps.cachedOtherAccountKeys = async () => ['another-account-key']
    let edited = ''
    h.deps.writeSettingsFile = async (environment, options) => {
      const outcome = await writeAntigravityConfigFile(environment, options)
      if (!written && reason === 'customer edit') edited = h.save(blocks)
      written = true
      return outcome
    }
    await expect(h.service.switchSource('account', h.resolver, true)).rejects.toThrow(/核实|确认|变化/)
    expect(written).toBe(true)
    expect(JSON.parse(fs.readFileSync(h.config, 'utf8'))).toEqual(JSON.parse(edited || before))
    expect(fs.existsSync(h.backup)).toBe(false)
    expect(JSON.stringify(h.logs)).not.toContain('another-account-key')
    expect(JSON.stringify(h.logs)).not.toContain(managedKey.key)
  })

  it.each(['empty', 'current', 'other'])('refuses changes to a previously %s configuration while resolving an agents key', async (initial) => {
    const h = setup()
    h.deps.preserveAccount = true
    h.deps.cachedAccountKeys = async () => [managedKey.key]
    h.deps.cachedOtherAccountKeys = async () => ['another-account-key']
    if (initial !== 'empty') h.save(buildAntigravityConfigBlocks(initial === 'current' ? own : { ...own, AGY_LLM_GATEWAY_API_KEY: 'another-account-key' }))
    let raw = ''
    h.resolver.mockImplementation(async () => {
      raw = h.save(blocks)
      return managedKey
    })
    const attempt = initial === 'other' ? h.service.switchSource('account', h.resolver, true) : h.service.openDesktop(h.resolver)
    await expect(attempt).rejects.toThrow('变化')
    expect(h.resolver).toHaveBeenCalledOnce()
    expect(h.launches).toEqual([])
    expect(fs.readFileSync(h.config, 'utf8')).toBe(raw)
    expect(fs.existsSync(h.backup)).toBe(false)
  })

  it('leaves customer model details intact on reopening the current account in the agents UI', async () => {
    const h = setup()
    const original = buildAntigravityConfigBlocks(own)
    const models = { ...original.models, labels: ['custom'] }
    const raw = h.save({ ...original, models })
    h.deps.preserveAccount = true
    h.deps.cachedAccountKeys = async () => [managedKey.key]
    await h.service.openDesktop(h.resolver)
    expect(fs.readFileSync(h.config, 'utf8')).toBe(raw)
  })

  it('does not treat another package’s legacy gateway as a fresh install in the agents UI', async () => {
    const h = setup(other)
    h.deps.preserveAccount = true
    await h.service.openDesktop(h.resolver)
    expect(h.resolver).not.toHaveBeenCalled()
    expect(h.legacyClears).toEqual([])
    expect(fs.existsSync(h.config)).toBe(false)
  })

  it('treats the other package as custom on inspection, follow and removal', async () => {
    const h = setup()
    const raw = h.save(blocks)
    const result = await h.service.inspectForWorkbench()
    await h.service.follow('route-changed')
    await h.service.switchSource('official', h.resolver)
    expect(result.desktop.configuration).toBe('custom')
    expect(h.resolver).not.toHaveBeenCalled()
    expect(fs.readFileSync(h.config, 'utf8')).toBe(raw)
    expect(fs.existsSync(h.backup)).toBe(false)
  })

  it('backs up the other package before an explicit open and restores both original blocks', async () => {
    const h = setup(other)
    const original = { ...blocks, gateway: { ...blocks.gateway, extra: 'keep' } }
    h.save(original)
    await h.service.openDesktop(h.resolver)
    await expect(readAntigravityGatewayBackup(h.backup)).resolves.toEqual(original)
    expect(JSON.parse(fs.readFileSync(h.config, 'utf8'))).toMatchObject(buildAntigravityConfigBlocks(own))
    await h.service.switchSource('official', h.resolver)
    expect(JSON.parse(fs.readFileSync(h.config, 'utf8'))).toMatchObject(original)
    expect(h.legacyClears).toEqual([])
  })

  it.each([own, other])('retires its own old values with a disabled gateway at $AGY_LLM_GATEWAY_URL', async (disabled) => {
    const h = setup(own)
    const original = buildAntigravityConfigBlocks(disabled)
    const raw = h.save({ ...original, gateway: { ...original.gateway, enabled: false } })
    await h.service.follow('account-changed')
    expect(h.legacyClears).toEqual([own])
    expect(fs.readFileSync(h.config, 'utf8')).toBe(raw)
    expect(fs.existsSync(h.backup)).toBe(false)
    expect(h.resolver).not.toHaveBeenCalled()
  })

  it('does not replace the other package if it appears during an account change', async () => {
    const h = setup()
    h.save(buildAntigravityConfigBlocks(own))
    h.resolver.mockImplementation(async () => {
      h.save(blocks)
      return managedKey
    })
    await h.service.follow('account-changed')
    expect(h.resolver).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fs.readFileSync(h.config, 'utf8'))).toMatchObject(blocks)
    expect(fs.existsSync(h.backup)).toBe(false)
  })

  it('keeps gateway fields saved while a new account key is being resolved', async () => {
    const h = setup()
    const original = buildAntigravityConfigBlocks({ ...own, AGY_LLM_GATEWAY_API_KEY: 'previous-account-key' })
    h.save(original)
    let latest = ''
    h.resolver.mockImplementation(async () => {
      latest = h.save({ ...original, gateway: { ...original.gateway, customHeaders: { 'X-Test': 'private-value' } } })
      return managedKey
    })

    await h.service.follow('account-changed')

    expect(h.resolver).toHaveBeenCalledOnce()
    expect(fs.readFileSync(h.config, 'utf8')).toBe(latest)
    expect(h.logs.map((entry) => entry.event)).not.toContain('antigravity.settings.followed')
    expect(JSON.stringify(h.logs)).not.toContain('private-value')
    expect(fs.existsSync(h.backup)).toBe(false)
  })

  it('never moves custom gateway headers or signs a key for an ambiguous model list', async () => {
    const original = buildAntigravityConfigBlocks({ ...own, AGY_LLM_GATEWAY_URL: ownUrl.replace('-direct', '') })
    for (const settings of [
      { ...original, gateway: { ...original.gateway, customHeaders: { 'X-Test': 'private-value' } } },
      { ...original, models: { ...original.models, list: [{ modelId: 'gemini-4-neon' }, { id: 'unknown' }] } },
    ]) {
      const h = setup()
      const raw = h.save(settings)
      h.deps.cachedAccountKeys = async () => [managedKey.key]
      await h.service.follow('route-changed')
      h.deps.cachedAccountKeys = async () => []
      await h.service.follow('account-changed')
      expect(fs.readFileSync(h.config, 'utf8')).toBe(raw)
      expect(h.resolver).not.toHaveBeenCalled()
      expect(h.logs.map((entry) => entry.event)).not.toContain('antigravity.settings.followed')
      expect(JSON.stringify(h.logs)).not.toContain('private-value')
    }
  })

  it('keeps model details saved while a route change is checking the account cache', async () => {
    const h = setup()
    const original = buildAntigravityConfigBlocks({ ...own, AGY_LLM_GATEWAY_URL: ownUrl.replace('-direct', '') })
    h.save(original)
    let latest = ''
    h.deps.cachedAccountKeys = async () => {
      const list = own.AGY_LLM_GATEWAY_MODELS.split(',').map((modelId) => ({ modelId, displayName: 'custom' }))
      latest = h.save({ ...original, models: { ...original.models, list } })
      return [managedKey.key]
    }

    await h.service.follow('route-changed')

    expect(h.resolver).not.toHaveBeenCalled()
    expect(fs.readFileSync(h.config, 'utf8')).toBe(latest)
    expect(h.logs.map((entry) => entry.event)).not.toContain('antigravity.settings.followed')
  })

  it('changes only the gateway when the customer annotated the existing model menu', async () => {
    const h = setup()
    const original = buildAntigravityConfigBlocks({ ...own, AGY_LLM_GATEWAY_URL: ownUrl.replace('-direct', '') })
    const list = own.AGY_LLM_GATEWAY_MODELS.split(',').map((modelId) => ({ modelId, displayName: 'custom' }))
    const models = { ...original.models, list, labels: ['local'] }
    h.save({ ...original, models })
    h.deps.cachedAccountKeys = async () => [managedKey.key]
    await h.service.follow('route-changed')
    expect(h.resolver).not.toHaveBeenCalled()
    expect(JSON.parse(fs.readFileSync(h.config, 'utf8'))).toEqual({
      userSettings: { theme: 'dark' }, gateway: buildAntigravityConfigBlocks(own).gateway, models,
    })
    h.deps.cachedAccountKeys = async () => []
    h.resolver.mockResolvedValue({ ...managedKey, key: 'next-account-key' })
    await h.service.follow('account-changed')
    expect(JSON.parse(fs.readFileSync(h.config, 'utf8'))).toEqual({
      userSettings: { theme: 'dark' }, gateway: { ...buildAntigravityConfigBlocks(own).gateway, apiKey: 'next-account-key' }, models,
    })
  })

  it('still switches accounts when only preferences and object key order changed', async () => {
    const h = setup()
    const original = buildAntigravityConfigBlocks({ ...own, AGY_LLM_GATEWAY_API_KEY: 'previous-account-key' })
    h.save(original)
    const userSettings = { theme: 'light', compactMode: true }
    h.resolver.mockImplementation(async () => {
      h.save({ userSettings, models: original.models, gateway: Object.fromEntries(Object.entries(original.gateway).reverse()) })
      return managedKey
    })

    await h.service.follow('account-changed')

    expect(JSON.parse(fs.readFileSync(h.config, 'utf8'))).toEqual({ userSettings, ...buildAntigravityConfigBlocks(own) })
    expect(h.logs.map((entry) => entry.event)).toContain('antigravity.settings.followed')
  })

  it('does not trust a stale active route from another package', async () => {
    const h = setup(undefined, otherUrl)
    const raw = h.save(buildAntigravityConfigBlocks(own))
    await h.service.follow('route-changed')
    expect(h.resolver).not.toHaveBeenCalled()
    expect(fs.readFileSync(h.config, 'utf8')).toBe(raw)
  })

  it('refuses an explicit write to a stale route before resolving credentials', async () => {
    const h = setup(undefined, otherUrl)
    await expect(h.service.openDesktop(h.resolver)).rejects.toThrow('线路')
    expect(h.resolver).not.toHaveBeenCalled()
    expect(h.launches).toEqual([])
    expect(fs.existsSync(h.config)).toBe(false)
  })

  it('migrates only its own legacy settings on both Windows and macOS', async () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const options = {
        platform, files: [windowsDesktop], directories: [macBundle],
        overrides: { packageSite, gatewayBaseUrl: () => ownUrl, accountOwner: () => 'test-owner' },
      }
      const h = harness({ ...options, legacy: own })
      await h.service.follow('account-changed')
      expect(h.legacyClears).toEqual([own])
      expect(h.writes).toEqual([own])
      const untouched = harness({ ...options, legacy: other })
      await untouched.service.follow('account-changed')
      expect(untouched.legacyClears).toEqual([])
      expect(untouched.writes).toEqual([])
    }
  })
})

// 0.2.25、0.2.26 把设置写在 Windows 用户环境变量、Mac 的 gateway.sh 里，它们逐项盖过设置文件（12-06 实测）：
// 升级上来以后搬进设置文件、撤掉。
describe('createAntigravityService retiring what an older version wrote', () => {
  const previousMenu = { ...writtenEnvironment, AGY_LLM_GATEWAY_MODELS: 'gemini-3.8-flash,gemini-4-argon,gemini-4-carbon,gemini-4-hydrogen,gemini-4-neon,gemini-4-neon-max' }
  const ownGateway: AntigravityEnvironmentValues = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://gateway.example.com' }

  it('finishes an older interrupted Windows removal using the settings that received the migration', async () => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = previousMenu
    const h = harness({ files: [windowsDesktop], legacy: left, stored: writtenEnvironment, overrides: { hasWindowsEnvironment: async () => true } })
    await h.service.configure(resolveKey)
    expect(h.legacyClears).toEqual([left])
    expect(h.writes).toEqual([writtenEnvironment])
    expect(JSON.stringify(h.logs)).not.toContain(managedKey.key)
  })

  it.each([1, 2, 3])('resumes after %i Windows removals on restart, even without a gateway in the config file', async (count) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-retire-')))
    try {
      const options = {
        hasWindowsEnvironment: async () => true,
        accountSource: () => 'official' as const, saveAccountSource: async () => undefined,
        externalGatewayBackupPath: path.join(root, 'external.json'),
      }
      const first = harness({
        files: [windowsDesktop], legacy: previousMenu,
        overrides: { ...options, clearWindowsEnvironment: async () => { throw new Error('interrupted') } },
      })
      await expect(first.service.switchSource('official', resolveKey)).rejects.toThrow('interrupted')
      const left: AntigravityEnvironmentValues = { ...previousMenu }
      for (const name of (['AGY_LLM_GATEWAY_API_KEY', 'AGY_LLM_GATEWAY_MODELS', 'AGY_LLM_GATEWAY_WIRE_PROTOCOL'] as const).slice(0, count)) delete left[name]
      const restart = harness({ files: [windowsDesktop], legacy: left, overrides: options })
      for (const file of fs.readdirSync(root)) expect(fs.readFileSync(path.join(root, file), 'utf8')).not.toContain(managedKey.key)
      await restart.service.switchSource('official', resolveKey)
      expect(restart.legacyClears).toEqual([left])
      expect(restart.writes).toEqual([])
      expect(fs.readdirSync(root)).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps the original evidence when switching to Google removes the gateway before the old settings', async () => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = previousMenu
    let stored: AntigravityEnvironmentValues = writtenEnvironment
    const h = harness({
      files: [windowsDesktop], legacy: left,
      overrides: {
        accountSource: () => 'official', saveAccountSource: async () => undefined, hasWindowsEnvironment: async () => true,
        readSettingsFile: async () => stored,
        clearSettingsFile: async (_options, managed) => {
          if (!managed(stored)) return 'unchanged'
          stored = {}
          return 'removed'
        },
      },
    })
    await h.service.switchSource('official', resolveKey)
    expect(h.legacyClears).toEqual([left])
    expect(h.writes).toEqual([])
    expect(stored).toEqual({})
  })

  it('keeps Windows removal progress separate when an old remainder has no site address', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-retire-')))
    try {
      const { AGY_LLM_GATEWAY_URL: _address, ...left } = previousMenu
      const { AGY_LLM_GATEWAY_API_KEY: _key, ...after } = left
      const options = {
        hasWindowsEnvironment: async () => true, accountSource: () => 'official' as const, saveAccountSource: async () => undefined,
        externalGatewayBackupPath: path.join(root, 'external.json'),
      }
      const first = harness({
        legacy: left, stored: writtenEnvironment,
        overrides: { ...options, packageSite: 'xm', clearWindowsEnvironment: async () => { throw new Error('interrupted') } },
      })
      await expect(first.service.switchSource('official', resolveKey)).rejects.toThrow('interrupted')
      const other = harness({ legacy: after, overrides: { ...options, packageSite: 'api' } })
      await expect(other.service.switchSource('official', resolveKey)).resolves.toMatchObject({ status: { external: true } })
      expect(other.legacyClears).toEqual([])
      const restart = harness({ legacy: after, overrides: { ...options, packageSite: 'xm' } })
      await restart.service.switchSource('official', resolveKey)
      expect(restart.legacyClears).toEqual([after])
      expect(fs.readdirSync(root)).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('can resume a second interruption after the old version already removed the address and credential', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-retire-')))
    try {
      const { AGY_LLM_GATEWAY_WIRE_PROTOCOL, AGY_LLM_GATEWAY_MODELS } = writtenEnvironment
      const options = {
        hasWindowsEnvironment: async () => true, accountSource: () => 'official' as const, saveAccountSource: async () => undefined,
        externalGatewayBackupPath: path.join(root, 'external.json'),
      }
      const first = harness({
        legacy: { AGY_LLM_GATEWAY_WIRE_PROTOCOL, AGY_LLM_GATEWAY_MODELS }, stored: writtenEnvironment,
        overrides: { ...options, clearWindowsEnvironment: async () => { throw new Error('interrupted') } },
      })
      await expect(first.service.switchSource('official', resolveKey)).rejects.toThrow('interrupted')
      const restart = harness({ legacy: { AGY_LLM_GATEWAY_WIRE_PROTOCOL }, overrides: options })
      await restart.service.switchSource('official', resolveKey)
      expect(restart.legacyClears).toEqual([{ AGY_LLM_GATEWAY_WIRE_PROTOCOL }])
      expect(fs.readdirSync(root)).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('never claims a different or incomplete third-party configuration as evidence for a leftover credential', async () => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = previousMenu
    for (const stored of [ownGateway, { ...writtenEnvironment, AGY_LLM_GATEWAY_API_KEY: 'other-customer' }, {}]) {
      const h = harness({ files: [windowsDesktop], legacy: left, stored, overrides: { hasWindowsEnvironment: async () => true } })
      await h.service.inspect()
      await h.service.configure(resolveKey)
      expect(h.legacyClears).toEqual([])
      expect(h.logs.some(({ event }) => event === 'antigravity.settings.legacy-retired')).toBe(false)
    }
  })

  it('does not use a superseded gateway when a retry leaves the config untouched', async () => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = previousMenu
    const h = harness({
      files: [windowsDesktop], legacy: left, stored: ownGateway,
      overrides: {
        accountSource: () => 'official', saveAccountSource: async () => undefined, hasWindowsEnvironment: async () => true,
        clearSettingsFile: async (_options, managed) => {
          expect(managed(writtenEnvironment)).toBe(true)
          expect(managed(ownGateway)).toBe(false)
          return 'unchanged'
        },
      },
    })
    await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('归属')
    expect(h.legacyClears).toEqual([])
  })

  it('does not hand a verified Windows remainder back to either program on the official account', async () => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = previousMenu
    const h = harness({
      files: [windowsDesktop, windowsCli], legacy: left, stored: writtenEnvironment,
      overrides: {
        env: { LOCALAPPDATA: windowsLocalAppData, PATH: 'C:\\Windows\\System32', ...left, AGY_LLM_GATEWAY_HEADERS: 'keep' },
        hasWindowsEnvironment: async () => true, accountSource: () => 'official',
      },
    })
    await h.service.openDesktop(resolveKey)
    await h.service.openCli(windowsWorkspace, resolveKey)
    for (const env of [h.launches[0].env, h.windowsTerminals[0].env]) {
      expect(Object.keys(env ?? {}).filter((key) => key.startsWith('AGY_'))).toEqual(['AGY_LLM_GATEWAY_HEADERS'])
    }
  })

  it('does not block an official launch for a partial unrelated gateway', async () => {
    const own = { AGY_LLM_GATEWAY_URL: 'https://other.example.com' }
    const h = harness({
      files: [windowsDesktop], legacy: own,
      overrides: {
        env: { LOCALAPPDATA: windowsLocalAppData, ...own },
        hasWindowsEnvironment: async () => true, accountSource: () => 'official',
      },
    })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches[0].env).toMatchObject(own)
    expect(h.legacyClears).toEqual([])
  })

  it('does not treat a custom model list as proof just because normalizing it would drop the extra model', async () => {
    const left = { AGY_LLM_GATEWAY_MODELS: previousMenu.AGY_LLM_GATEWAY_MODELS + ',customer-model' }
    const h = harness({
      files: [windowsDesktop], legacy: left, stored: writtenEnvironment,
      overrides: { hasWindowsEnvironment: async () => true, accountSource: () => 'official' },
    })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.legacyClears).toEqual([])
  })

  it('moves the old values into the config file on the first look, takes them away, and tells the window once', async () => {
    const onFollowed = vi.fn()
    const hasWindowsEnvironment = vi.fn(async () => true)
    const h = harness({ files: [windowsDesktop], legacy: previousMenu, overrides: { onFollowed, hasWindowsEnvironment } })
    await h.service.inspect()
    await vi.waitFor(() => expect(onFollowed).toHaveBeenCalledTimes(1))
    // The menu is taken in today's shape: the four official rows, Neon first (#2288).
    expect(h.writes).toEqual([writtenEnvironment])
    expect(h.legacyClears).toEqual([previousMenu])
    expect(h.logs.find((entry) => entry.event === 'antigravity.settings.legacy-retired')?.detail).toEqual({ moved: true, outcome: 'removed' })
    expect(JSON.stringify(h.logs)).not.toContain(managedKey.key)
    // Done for this run: the next look asks nothing.
    await h.service.inspect()
    await h.service.openDesktop(resolveKey)
    expect(hasWindowsEnvironment).toHaveBeenCalledTimes(1)
  })

  it('does the same on a Mac, where the old values sit in gateway.sh', async () => {
    const h = harness({ platform: 'darwin', directories: [macBundle], legacy: previousMenu })
    await h.service.inspect()
    await vi.waitFor(() => expect(h.legacyClears).toEqual([previousMenu]))
    expect(h.writes).toEqual([writtenEnvironment])
  })

  it('only takes the old values away when the config file already has a gateway, or the customer chose their own Google account', async () => {
    const existing = harness({ files: [windowsDesktop], legacy: previousMenu, stored: ownGateway })
    await existing.service.configure(resolveKey)
    expect(existing.legacyClears).toEqual([previousMenu])
    expect(existing.writes).toEqual([writtenEnvironment])

    const official = harness({ files: [windowsDesktop], legacy: previousMenu, stored: writtenEnvironment, overrides: { accountSource: () => 'official', saveAccountSource: async () => undefined } })
    await official.service.switchSource('official', resolveKey)
    expect(official.legacyClears).toEqual([previousMenu])
    expect(official.writes).toEqual([])
  })

  it('takes the old values away before writing, so the write goes into a file nothing overrides any more', async () => {
    const order: string[] = []
    const h = harness({
      files: [windowsDesktop],
      legacy: writtenEnvironment,
      stored: ownGateway,
      overrides: {
        clearWindowsEnvironment: async () => { order.push('clear'); return 'removed' },
        writeSettingsFile: async () => { order.push('write'); return 'written' },
      },
    })
    await h.service.openDesktop(resolveKey)
    expect(order).toEqual(['clear', 'write'])
  })

  it('leaves values it did not write, and stops looking for the rest of the run', async () => {
    const readWindowsEnvironment = vi.fn(async () => ownGateway)
    const h = harness({ files: [windowsDesktop], legacy: ownGateway, overrides: { readWindowsEnvironment } })
    await h.service.inspect()
    await h.service.configure(resolveKey)
    expect(h.legacyClears).toEqual([])
    expect(readWindowsEnvironment).toHaveBeenCalledTimes(1)
  })

  it('reads with PowerShell after all when reg.exe cannot tell, and says so in the log', async () => {
    const readWindowsEnvironment = vi.fn(async () => ({}))
    const h = harness({ files: [windowsDesktop], overrides: { hasWindowsEnvironment: async () => { throw new Error('spawn reg.exe ENOENT') }, readWindowsEnvironment } })
    await h.service.configure(resolveKey)
    expect(readWindowsEnvironment).toHaveBeenCalledTimes(1)
    expect(h.logs.map((entry) => entry.event)).toContain('antigravity.settings.legacy-probe-failed')
  })

  it('writes the settings even when the old values cannot be taken away, tries again on the next write, and not on every look', async () => {
    const clearWindowsEnvironment = vi.fn(async () => { throw new Error('无法确认 Antigravity 的连接设置是否已撤除，请重试') })
    const h = harness({ files: [windowsDesktop], legacy: previousMenu, stored: ownGateway, overrides: { clearWindowsEnvironment } })
    await h.service.inspect()
    await vi.waitFor(() => expect(clearWindowsEnvironment).toHaveBeenCalledTimes(1))
    await h.service.inspect()
    expect(clearWindowsEnvironment).toHaveBeenCalledTimes(1)
    await expect(h.service.configure(resolveKey)).resolves.toMatchObject({ configured: false })
    expect(clearWindowsEnvironment).toHaveBeenCalledTimes(2)
    expect(h.writes).toEqual([writtenEnvironment])
    expect(h.logs.filter((entry) => entry.event === 'antigravity.settings.legacy-failed')).toHaveLength(2)
  })

  it('refuses to call the switch back to the Google account done while the old values are still there', async () => {
    const h = harness({
      files: [windowsDesktop],
      legacy: writtenEnvironment,
      overrides: {
        saveAccountSource: async () => undefined,
        clearWindowsEnvironment: async () => { throw new Error('无法确认 Antigravity 的连接设置是否已撤除，请重试') },
      },
    })
    await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('无法确认 Antigravity 的连接设置是否已撤除，请重试')
  })

  it('does not look at all from an elevated session, or with neither part installed', async () => {
    for (const options of [{ files: [windowsDesktop], executionMode: 'trusted-only' as const }, { files: [] }]) {
      const hasWindowsEnvironment = vi.fn(async () => true)
      const h = harness({ ...options, legacy: writtenEnvironment, overrides: { hasWindowsEnvironment } })
      await h.service.inspect()
      await h.service.follow('account-changed')
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(hasWindowsEnvironment).not.toHaveBeenCalled()
      expect(h.legacyClears).toEqual([])
    }
  })
})

describe('createAntigravityService inspect with the account cache', () => {
  it('shows the current account only when the key is the one it cached', async () => {
    const accountKeys = vi.fn(async () => [managedKey.key])
    const current = harness({ files: [windowsDesktop], stored: writtenEnvironment, overrides: { cachedAccountKeys: accountKeys } })
    await expect(current.service.inspect()).resolves.toMatchObject({ configured: true })
    const switched = harness({ files: [windowsDesktop], stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_API_KEY: 'sk-previous-account-0123456789' }, overrides: { cachedAccountKeys: accountKeys } })
    await expect(switched.service.inspect()).resolves.toMatchObject({ configured: false })
    const unreadable = harness({ files: [windowsDesktop], stored: writtenEnvironment, overrides: { cachedAccountKeys: async () => { throw new Error('缓存坏了') } } })
    await expect(unreadable.service.inspect()).resolves.toMatchObject({ configured: false })
  })

  it('does not open the account cache for settings on another line', async () => {
    const accountKeys = vi.fn(async () => [managedKey.key])
    const h = harness({ files: [windowsDesktop], stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' }, overrides: { cachedAccountKeys: accountKeys } })
    await expect(h.service.inspect()).resolves.toMatchObject({ configured: false })
    expect(accountKeys).not.toHaveBeenCalled()
  })
})

describe('withoutManagedAntigravityEnvironment', () => {
  it('drops the settings the app wrote, whatever their case, and keeps everything else', () => {
    const env = { PATH: 'C:\\Windows', agy_llm_gateway_url: gatewayBaseUrl, AGY_LLM_GATEWAY_API_KEY: managedKey.key, AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai', AGY_LLM_GATEWAY_MODELS: 'gemini-3.8-flash', AGY_LLM_GATEWAY_HEADERS: 'X-Team: a' }
    expect(withoutManagedAntigravityEnvironment(env)).toEqual({ PATH: 'C:\\Windows', AGY_LLM_GATEWAY_HEADERS: 'X-Team: a' })
  })

  it('hands a gateway the user set up themselves through untouched, and an environment without one as it is', () => {
    const own = { PATH: '/usr/bin', ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://gateway.example.com' }
    expect(withoutManagedAntigravityEnvironment(own)).toBe(own)
    const plain = { PATH: '/usr/bin' }
    expect(withoutManagedAntigravityEnvironment(plain)).toBe(plain)
  })
})

describe('createAntigravityService on the official account', () => {
  const ownGateway: AntigravityEnvironmentValues = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://gateway.example.com' }

  const otherSite = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://api.solov.cc' }

  function officialHarness(options: HarnessOptions & { source?: AccountSourceTarget } = {}) {
    let source: AccountSourceTarget = options.source ?? 'official'
    let stored: AntigravityEnvironmentValues = options.stored ?? {}
    const saved: AccountSourceTarget[] = []
    const clears: AntigravityEnvironmentValues[] = []
    const reads = { count: 0 }
    const h = harness({
      ...options,
      overrides: {
        accountSource: () => source,
        saveAccountSource: async (next) => { saved.push(next); source = next },
        readSettingsFile: async () => {
          reads.count += 1
          return stored
        },
        writeSettingsFile: async (environment) => { h.writes.push(environment); stored = environment; return 'written' },
        clearSettingsFile: async (_fileOptions, isManaged) => {
          if (!isManaged(stored)) return 'unchanged'
          clears.push(stored)
          stored = {}
          return 'removed'
        },
        ...options.overrides,
      },
    })
    return Object.assign(h, { saved, clears, reads, source: () => source, stored: () => stored })
  }

  it('switches back by remembering the choice and taking away the settings it wrote, without signing anything', async () => {
    const h = officialHarness({ files: [windowsCli, windowsDesktop], source: 'account', stored: writtenEnvironment })
    const resolver = vi.fn(resolveKey)
    const result = await h.service.switchSource('official', resolver)
    expect(result).toEqual({
      status: { supported: true, cliInstalled: true, desktopInstalled: true, configured: false, official: true },
      message: '已切回官方账号。下次打开 Antigravity 时请使用您自己的 Google 账号登录；如 Antigravity 正在运行，请完全退出后重新打开。',
    })
    expect(h.saved).toEqual(['official'])
    expect(h.clears).toEqual([writtenEnvironment])
    expect(h.writes).toEqual([])
    expect(resolver).not.toHaveBeenCalled()
    expect(JSON.stringify(h.logs)).not.toContain(managedKey.key)
    expect(JSON.stringify(h.logs)).not.toContain(gatewayBaseUrl)
  })

  it('takes away the settings on macOS the same way', async () => {
    const h = officialHarness({ platform: 'darwin', directories: [macBundle], files: [macCli], source: 'account', stored: writtenEnvironment })
    await expect(h.service.switchSource('official', resolveKey)).resolves.toMatchObject({ status: { official: true } })
    expect(h.clears).toEqual([writtenEnvironment])
  })

  it('leaves a gateway the user set up themselves, and settings that are not there, alone', async () => {
    for (const stored of [ownGateway, {}]) {
      const h = officialHarness({ files: [windowsDesktop], source: 'account', stored })
      await expect(h.service.switchSource('official', resolveKey)).resolves.toMatchObject({ status: stored === ownGateway ? { external: true } : { official: true } })
      expect(h.clears).toEqual([])
      expect(h.stored()).toEqual(stored)
    }
  })

  it('takes its own block out of the config file first, even when what an older version left cannot be taken away', async () => {
    const h = officialHarness({
      files: [windowsDesktop],
      source: 'account',
      stored: writtenEnvironment,
      legacy: writtenEnvironment,
      overrides: { clearWindowsEnvironment: async () => { throw new Error('无法确认 Antigravity 的连接设置是否已撤除，请重试') } },
    })
    await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('无法确认 Antigravity 的连接设置是否已撤除，请重试')
    // The config file no longer points at the relay, so an app opened from the Dock or Start menu stops using it.
    expect(h.clears).toEqual([writtenEnvironment])
    expect(h.stored()).toEqual({})
  })

  it('does not keep the official choice when taking the settings away did not finish', async () => {
    for (const failure of ['config-file', 'older-version'] as const) {
      const h = officialHarness({
        files: [windowsDesktop],
        source: 'account',
        stored: writtenEnvironment,
        legacy: failure === 'older-version' ? writtenEnvironment : {},
        overrides: failure === 'config-file'
          ? { clearSettingsFile: async () => { throw new Error('无法读取 Antigravity 的设置') } }
          : { clearWindowsEnvironment: async () => { throw new Error('无法确认 Antigravity 的连接设置是否已撤除，请重试') } },
      })
      await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow()
      // Writes waiting in the queue saw the official choice while it was being taken away; then it goes back.
      expect(h.saved).toEqual(['official', 'account'])
      await expect(h.service.inspect()).resolves.not.toHaveProperty('official')
    }
  })

  it('stays on the official account when a repeated switch back cannot finish', async () => {
    const h = officialHarness({
      files: [windowsDesktop],
      source: 'official',
      stored: writtenEnvironment,
      overrides: { clearSettingsFile: async () => { throw new Error('无法读取 Antigravity 的设置') } },
    })
    await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('无法读取 Antigravity 的设置')
    expect(h.saved).toEqual(['official'])
  })

  it('reports the failed switch, not the failed restore of the earlier choice', async () => {
    let calls = 0
    const h = officialHarness({
      files: [windowsDesktop],
      source: 'account',
      stored: writtenEnvironment,
      overrides: {
        clearSettingsFile: async () => { throw new Error('无法读取 Antigravity 的设置') },
        saveAccountSource: async () => {
          calls += 1
          if (calls > 1) throw new Error('settings.json is read-only')
        },
      },
    })
    await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('无法读取 Antigravity 的设置')
    expect(h.logs.map((entry) => entry.event)).toContain('antigravity.settings.source-restore-failed')
  })

  it('switches to the current account by signing a key and writing it', async () => {
    const h = officialHarness({ files: [windowsDesktop], source: 'official' })
    const result = await h.service.switchSource('account', resolveKey)
    expect(h.saved).toEqual(['account'])
    expect(h.writes).toEqual([writtenEnvironment])
    expect(result).toEqual({
      status: { supported: true, cliInstalled: false, desktopInstalled: true, configured: true },
      message: '已改用当前账号。如 Antigravity 正在运行，请完全退出后重新打开以生效。',
    })

    // On a Mac it is the same config file; the terminal startup file is not part of switching.
    const mac = officialHarness({ platform: 'darwin', directories: [macBundle], source: 'official' })
    await mac.service.switchSource('account', resolveKey)
    expect(mac.writes).toEqual([writtenEnvironment])
    expect(mac.profiles).toBe(0)
  })

  it('keeps the current-account choice when the key cannot be signed, and says why', async () => {
    const h = officialHarness({ files: [windowsDesktop], source: 'official' })
    await expect(h.service.switchSource('account', () => Promise.reject(new Error('服务暂时不可用，请稍后重试')))).rejects.toThrow('服务暂时不可用')
    expect(h.source()).toBe('account')
    expect(h.writes).toEqual([])
    await expect(h.service.inspect()).resolves.toMatchObject({ configured: false })
  })

  it('refuses an unknown choice, an elevated Windows session and a version that cannot remember the choice', async () => {
    const h = officialHarness({ files: [windowsDesktop], source: 'account', stored: writtenEnvironment })
    await expect(h.service.switchSource('manual' as AccountSourceTarget, resolveKey)).rejects.toThrow('未知的账号来源')
    const elevated = officialHarness({ files: [windowsDesktop], source: 'account', stored: writtenEnvironment, executionMode: 'trusted-only' })
    await expect(elevated.service.switchSource('official', resolveKey)).rejects.toBeInstanceOf(AntigravityElevatedSessionError)
    const old = harness({ files: [windowsDesktop], stored: writtenEnvironment })
    await expect(old.service.switchSource('official', resolveKey)).rejects.toThrow('当前版本不支持切换 Antigravity 的账号')
    expect([...h.saved, ...elevated.saved, ...h.clears, ...elevated.clears]).toEqual([])
  })

  it('reports both cards on the official account only when no gateway is left in its settings', async () => {
    const both = { supported: true, cliInstalled: true, desktopInstalled: true, configured: false }
    const files = [windowsCli, windowsDesktop]
    await expect(officialHarness({ files }).service.inspect()).resolves.toEqual({ ...both, official: true })
    for (const stored of [ownGateway, otherSite, writtenEnvironment]) {
      await expect(officialHarness({ files, stored }).service.inspect()).resolves.toEqual({ ...both, external: true })
    }
    const unreadable = officialHarness({ files, overrides: { readSettingsFile: async () => { throw new Error('无法读取 Antigravity 的设置') } } })
    await expect(unreadable.service.inspect()).resolves.toEqual({ ...both, external: true })
  })

  it('checks the inherited remainder the same way for the cards, workbench and launch', async () => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = writtenEnvironment
    const env = { LOCALAPPDATA: windowsLocalAppData, ...left }
    const h = officialHarness({
      files: [windowsDesktop], legacy: left, stored: writtenEnvironment, source: 'account',
      overrides: { env, hasWindowsEnvironment: async () => true },
    })
    const result = await h.service.switchSource('official', resolveKey)
    expect(result.status).toMatchObject({ official: true })
    expect((await h.service.inspectForWorkbench()).desktop.configuration).toBe('official')
    env.AGY_LLM_GATEWAY_MODELS = 'custom'
    await expect(h.service.inspect()).resolves.toMatchObject({ external: true })
    expect((await h.service.inspectForWorkbench()).desktop.configuration).toBe('custom')
  })

  it.each(['xm', 'api'] as const)('retries the exact verified Windows remainder after another interruption on %s', async (packageSite) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-retire-')))
    try {
      const stored = packageSite === 'xm' ? writtenEnvironment : otherSite
      const { AGY_LLM_GATEWAY_URL: _address, ...left } = stored
      let pending: AntigravityEnvironmentValues = left
      const attempts: AntigravityEnvironmentValues[] = []
      const h = officialHarness({
        source: 'account', files: [windowsDesktop], stored,
        overrides: {
          packageSite, externalGatewayBackupPath: path.join(root, 'external.json'),
          hasWindowsEnvironment: async () => Object.keys(pending).length > 0,
          readWindowsEnvironment: async () => ({ ...pending }),
          clearWindowsEnvironment: async (values, options) => {
            expect(options?.verifiedRemainder).toBe(true)
            attempts.push(values)
            if (attempts.length < 3) throw new Error('interrupted')
            pending = {}
            return 'removed'
          },
        },
      })
      const switchBack = () => h.service.switchSource('official', resolveKey)
      await expect(switchBack()).rejects.toThrow('interrupted')
      expect(h.stored()).toEqual({})
      expect(h.source()).toBe('account')
      const [progress] = fs.readdirSync(root)
      expect(fs.readFileSync(path.join(root, progress), 'utf8')).not.toContain(managedKey.key)
      // A fresh instance cannot use a keyless progress file as proof for a credential.
      const restarted = officialHarness({
        legacy: left, source: 'account',
        overrides: { packageSite, externalGatewayBackupPath: path.join(root, 'external.json'), hasWindowsEnvironment: async () => true },
      })
      await expect(restarted.service.switchSource('official', resolveKey)).rejects.toThrow('归属')
      expect(restarted.legacyClears).toEqual([])
      await expect(switchBack()).rejects.toThrow('interrupted')
      await expect(switchBack()).resolves.toMatchObject({ status: { official: true } })
      expect(attempts).toEqual([left, left, left])
      expect(h.clears).toEqual([stored])
      expect(h.writes).toEqual([])
      expect(fs.readdirSync(root)).toEqual([])
      expect(JSON.stringify(h.logs)).not.toContain(managedKey.key)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([1, 2, 3])('finishes a verified retry after %i more removals without passing the inherited values back', async (count) => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = writtenEnvironment
    let pending: AntigravityEnvironmentValues = { ...left }
    const expected: AntigravityEnvironmentValues = { ...left }
    for (const name of (['AGY_LLM_GATEWAY_API_KEY', 'AGY_LLM_GATEWAY_MODELS', 'AGY_LLM_GATEWAY_WIRE_PROTOCOL'] as const).slice(0, count)) {
      delete expected[name]
    }
    const attempts: AntigravityEnvironmentValues[] = []
    const h = officialHarness({
      source: 'account', stored: writtenEnvironment, files: [windowsDesktop],
      overrides: {
        env: { LOCALAPPDATA: windowsLocalAppData, ...left, AGY_LLM_GATEWAY_HEADERS: 'keep' },
        hasWindowsEnvironment: async () => Object.keys(pending).length > 0,
        readWindowsEnvironment: async () => pending,
        clearWindowsEnvironment: async (values) => {
          attempts.push(values)
          if (attempts.length === 1) {
            pending = expected
            throw new Error('interrupted')
          }
          pending = {}
          return 'removed'
        },
      },
    })
    await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('interrupted')
    await expect(h.service.switchSource('official', resolveKey)).resolves.toMatchObject({ status: { official: true } })
    expect(attempts).toEqual(count === 3 ? [left] : [left, expected])
    await h.service.openDesktop(resolveKey)
    expect(h.launches[0].env).toMatchObject({ AGY_LLM_GATEWAY_HEADERS: 'keep' })
    for (const name of antigravityGatewayVariableNames) expect(h.launches[0].env).not.toHaveProperty(name)
  })

  it('does not reuse a verified Windows remainder after any of its values change', async () => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = writtenEnvironment
    await fc.assert(fc.asyncProperty(fc.constantFrom(...Object.keys(left)), fc.uuid(), async (field, replacement) => {
      let pending = left
      const clearWindowsEnvironment = vi.fn(async () => { throw new Error('interrupted') })
      const h = officialHarness({
        source: 'account', stored: writtenEnvironment,
        overrides: { hasWindowsEnvironment: async () => true, readWindowsEnvironment: async () => pending, clearWindowsEnvironment },
      })
      await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('interrupted')
      pending = { ...left, [field]: replacement }
      await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('归属')
      pending = left
      await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow('归属')
      expect(clearWindowsEnvironment).toHaveBeenCalledTimes(1)
      expect(h.source()).toBe('account')
    }))
  })

  it('shares the removed gateway with an inspection already waiting for the Windows probe', async () => {
    const { AGY_LLM_GATEWAY_URL: _address, ...left } = writtenEnvironment
    let resume!: () => void
    const probe = new Promise<void>((resolve) => { resume = resolve })
    const h = officialHarness({
      files: [windowsDesktop], legacy: left, stored: writtenEnvironment, source: 'account',
      overrides: { hasWindowsEnvironment: async () => { await probe; return true } },
    })
    await h.service.inspect()
    const switching = h.service.switchSource('official', resolveKey)
    await vi.waitFor(() => expect(h.clears).toHaveLength(1))
    resume()
    await expect(switching).resolves.toMatchObject({ status: { official: true } })
    expect(h.legacyClears).toEqual([left])
    expect(h.writes).toEqual([])
  })

  it.each([['xm', otherSite], ['api', writtenEnvironment]] as const)('keeps a partial Windows gateway of the other site in the %s package', async (packageSite, other) => {
    const legacy = { AGY_LLM_GATEWAY_URL: other.AGY_LLM_GATEWAY_URL }
    const h = officialHarness({ files: [windowsDesktop], legacy, source: 'account', overrides: { packageSite } })
    await expect(h.service.switchSource('official', resolveKey)).resolves.toMatchObject({ status: { external: true }, message: externalInUse })
    expect(h.legacyClears).toEqual([])
    expect(h.writes).toEqual([])
  })

  // 另一个站点的安装包留下的那份，这个包不动它。选了官方账号以后 Antigravity 还照那份连，哪一处都不能说成 Google 账号。
  it.each([['xm', otherSite], ['api', writtenEnvironment]] as const)('never calls it the official account while the settings of the other site are in use (%s package)', async (packageSite, stored) => {
    const baseUrl = packageSite === 'xm' ? gatewayBaseUrl : 'https://api.solov.cc'
    for (const platform of ['win32', 'darwin'] as const) {
      const place = platform === 'win32' ? { files: [windowsCli, windowsDesktop] } : { files: [macCli], directories: [macBundle] }
      for (const left of [{ stored }, { legacy: stored }]) {
        const h = officialHarness({ platform, ...place, ...left, source: 'account', overrides: { packageSite, gatewayBaseUrl: () => baseUrl } })
        const result = await h.service.switchSource('official', resolveKey)
        expect(result).toMatchObject({ status: { external: true }, message: externalInUse })
        expect(result.status).not.toHaveProperty('official')
        await expect(h.service.inspect()).resolves.toEqual(result.status)
        expect((await h.service.inspectForWorkbench()).cli.configuration).toBe('custom')
        expect([h.clears, h.legacyClears, h.writes]).toEqual([[], [], []])
      }
    }
  })

  it('opens the Windows app without a key, after taking away settings the app wrote', async () => {
    // Xingmang itself was started while the old settings were still there: the app must not be handed them.
    const h = officialHarness({ files: [windowsDesktop], stored: writtenEnvironment,
      overrides: { env: { LOCALAPPDATA: windowsLocalAppData, PATH: 'C:\\Windows\\System32', ...writtenEnvironment } } })
    const resolver = vi.fn(resolveKey)
    await expect(h.service.openDesktop(resolver)).resolves.toEqual({ opened: true })
    expect(resolver).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
    expect(h.clears).toEqual([writtenEnvironment])
    expect(h.launches).toEqual([expect.objectContaining({ executable: windowsDesktop, argv: [] })])
    expect(Object.keys(h.launches[0].env).filter((name) => name.startsWith('AGY_'))).toEqual([])
    expect(h.launches[0].env.LOCALAPPDATA).toBe(windowsLocalAppData)
  })

  it('asks to close a Windows app that was started with the relay settings before they were taken away', async () => {
    const h = officialHarness({ files: [windowsDesktop], stored: writtenEnvironment, runningWindows: [windowsDesktop] })
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    expect(h.launches).toEqual([])
    // Nothing was taken away (the settings were already gone): a running app is brought forward.
    const settled = officialHarness({ files: [windowsDesktop], runningWindows: [windowsDesktop] })
    await expect(settled.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
  })

  it('starts the Mac app without the relay settings, even ones it inherited, and asks to close one started with them', async () => {
    const h = officialHarness({ platform: 'darwin', directories: [macBundle], files: [macExecutable], source: 'account', launchPid: 4242,
      overrides: { env: { HOME: macHome, PATH: '/usr/bin:/bin', ...writtenEnvironment } } })
    await h.service.openDesktop(resolveKey)
    expect(h.launches[0].env).toEqual(expect.objectContaining(writtenEnvironment))
    h.setMacProcesses(`  4242 ${macExecutable}`)
    await h.service.switchSource('official', resolveKey)
    // The one running was started with the relay settings: close it first.
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: false, closeFirst: true })
    h.setMacProcesses('')
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches).toHaveLength(2)
    for (const name of Object.keys(writtenEnvironment)) expect(h.launches[1].env[name]).toBeUndefined()
    expect(h.launches[1].env.HOME).toBe(macHome)
    // The one it started without them is only brought forward.
    h.setMacProcesses(`  4242 ${macExecutable}`)
    await expect(h.service.openDesktop(resolveKey)).resolves.toEqual({ opened: true })
    expect(h.launches).toHaveLength(2)
  })

  it('opens agy on Windows without the relay settings it inherited, keeping a gateway the user set up', async () => {
    const windowsEnv = { LOCALAPPDATA: windowsLocalAppData, PATH: 'C:\\Windows\\System32' }
    const h = officialHarness({ files: [windowsCli], stored: writtenEnvironment, overrides: { env: { ...windowsEnv, ...writtenEnvironment } } })
    const resolver = vi.fn(resolveKey)
    await h.service.openCli(windowsWorkspace, resolver)
    expect(resolver).not.toHaveBeenCalled()
    expect(h.clears).toEqual([writtenEnvironment])
    expect(h.windowsTerminals).toHaveLength(1)
    for (const name of Object.keys(writtenEnvironment)) expect(h.windowsTerminals[0].env?.[name]).toBeUndefined()

    const own = officialHarness({ files: [windowsCli], stored: ownGateway, overrides: { env: { ...windowsEnv, ...ownGateway } } })
    await own.service.openCli(windowsWorkspace, resolveKey)
    expect(own.clears).toEqual([])
    expect(own.windowsTerminals[0].env).toEqual(expect.objectContaining(ownGateway))
  })

  it('opens agy on macOS after taking away the settings it would read', async () => {
    const h = officialHarness({ platform: 'darwin', files: [macCli], stored: writtenEnvironment })
    await h.service.openCli(macWorkspace, resolveKey)
    expect(h.clears).toEqual([writtenEnvironment])
    expect(h.writes).toEqual([])
    expect(h.macTerminals).toHaveLength(1)
  })

  it('finishes an install without signing or writing anything', async () => {
    const h = officialHarness({ files: [] })
    const progress: AntigravityProgress[] = []
    const resolver = vi.fn(resolveKey)
    await expect(h.service.install('desktop', resolver, (event) => progress.push(event))).resolves.toEqual({
      status: { supported: true, cliInstalled: false, desktopInstalled: false, configured: false, official: true },
    })
    expect(resolver).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
    expect(progress.map((event) => event.phase)).not.toContain('configuring')
  })

  it('does not follow an account or line change', async () => {
    const h = officialHarness({ files: [windowsCli, windowsDesktop], stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_API_KEY: 'sk-previous-account-0123456789' }, overrides: { accountOwner: () => 'solov:7', cachedAccountKeys: async () => [managedKey.key] } })
    const resolver = vi.fn(resolveKey)
    h.service.bindFollowKey(resolver)
    await h.service.follow('account-changed')
    await h.service.follow('route-changed')
    expect(h.reads.count).toBe(0)
    expect(resolver).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('writes nothing for an open that was still signing its key when the customer switched back', async () => {
    const h = officialHarness({ files: [windowsDesktop], source: 'account' })
    const slowKey = async () => {
      await h.service.switchSource('official', resolveKey)
      return managedKey
    }
    await expect(h.service.openDesktop(slowKey)).rejects.toThrow('已切回官方账号，本次未修改 Antigravity 的设置')
    expect(h.writes).toEqual([])
    expect(h.launches).toEqual([])
  })
})
