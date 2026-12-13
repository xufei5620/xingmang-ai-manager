import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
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
import type { AntigravityEnvironmentValues, AntigravityGatewayEnvironment } from './antigravity-gateway'
import { buildAntigravityConfigBlocks, readAntigravityConfigFile } from './antigravity-config-file'
import { ensureMacosAntigravityShellProfile, readMacosAntigravityEnvironment } from './antigravity-macos-environment'
import {
  antigravityCliLaunchQueueKey,
  antigravityDesktopLaunchQueueKey,
  antigravityDesktopMacCandidates,
  antigravityEnvironmentFingerprint,
  antigravityEnvironmentLine,
  AntigravityElevatedSessionError,
  antigravityInstallQueueKey,
  buildAntigravityDesktopWindowsProcessScript,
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
  let stored: AntigravityEnvironmentValues = options.stored ?? {}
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
    // 旧内存夹具中 stored 是已知的历史写入。真实文件夹具另核缓存或上一次落盘的指纹。
    legacyKeyOwned: () => true,
    readSettingsFile: async () => {
      if (options.readFails) throw new Error('无法读取 Antigravity 的设置')
      return stored
    },
    writeSettingsFile: async (environment) => {
      stored = environment
      state.writes.push(environment)
      return options.writeOutcome ?? 'written'
    },
    clearSettingsFile: async (_fileOptions, isManaged) => {
      if (!isManaged(stored)) return 'unchanged'
      stored = {}
      return 'removed'
    },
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

  it('finds both Windows installs and current settings', async () => {
    const { service } = harness({ files: [windowsCli, windowsDesktop], stored: writtenEnvironment })
    await expect(service.inspect()).resolves.toEqual({ supported: true, cliInstalled: true, desktopInstalled: true, configured: true })
  })

  it('treats unreadable settings as not configured and logs why', async () => {
    const { service, logs } = harness({ files: [windowsCli], readFails: true })
    await expect(service.inspect()).resolves.toEqual({ supported: true, cliInstalled: true, desktopInstalled: false, configured: false, incomplete: true })
    expect(logs.map((entry) => entry.event)).toContain('antigravity.settings.read-failed')
  })

  it('finds the Mac app in ~/Applications and settings for another line as stale', async () => {
    const { service } = harness({
      platform: 'darwin', directories: ['/Users/yoyo/Applications/Antigravity.app'], stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' },
    })
    await expect(service.inspect()).resolves.toEqual({ supported: true, cliInstalled: false, desktopInstalled: true, configured: false })
  })
})

describe('Antigravity shared source safety', () => {
  const homes: string[] = []
  afterEach(() => {
    for (const home of homes.splice(0)) fs.rmSync(home, { force: true, recursive: true })
  })

  const other = {
    gateway: { enabled: true, url: 'https://example.invalid', apiKey: 'fixture-private-foreign', custom: 3 },
    models: { defaultModelId: 'local', list: [{ modelId: 'local', name: 'Local' }] },
    userSettings: { theme: 'light' },
  }

  function shared(initial: object, extra: Partial<AntigravityServiceDependencies> = {}) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'manager-agy-')))
    homes.push(home)
    const file = path.join(home, '.gemini', 'config', 'config.json')
    const directory = path.join(home, 'manager')
    const platform = process.platform === 'win32' ? 'win32' : 'darwin'
    const save = (value: object) => fs.writeFileSync(file, JSON.stringify(value))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    save(initial)
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
    const protectedValues = new Map<string, string>()
    const confirm = vi.fn(async () => true)
    const sign = vi.fn(resolveKey)
    let source: AccountSourceTarget = 'account'
    const h = harness({
      platform, files: [macExecutable, path.join(home, '.local', 'bin', 'agy'), windowsCli, windowsDesktop], directories: [macBundle],
      overrides: {
        userHome: home, legacyKeyOwned: undefined, readSettingsFile: undefined, writeSettingsFile: undefined, clearSettingsFile: undefined,
        accountOwner: () => 'site:7', accountSource: () => source, saveAccountSource: async (next) => { source = next },
        cachedAccountKeys: async () => [managedKey.key], confirmTakeover: confirm,
        protection: { directory, cipher: {
          isEncryptionAvailable: () => true,
          encryptString: (plain) => {
            const id = String(protectedValues.size)
            protectedValues.set(id, plain)
            return Buffer.from(id)
          },
          decryptString: (data) => protectedValues.get(data.toString()) ?? '',
        } },
        ...extra,
      },
    })
    h.service.bindFollowKey(sign)
    return { ...h, read, save, sign, confirm, directory }
  }

  it('preserves an external gateway on open, install and follow, then restores only the two confirmed blocks', async () => {
    const h = shared(other)
    await expect(h.service.inspect()).resolves.toMatchObject({ external: true, configured: false })
    await expect(h.service.openDesktop(h.sign)).rejects.toThrow(/外部|已有/)
    await expect(h.service.openCli(macWorkspace, h.sign)).rejects.toThrow(/外部|已有/)
    const installed = await h.service.install('desktop', h.sign)
    expect(installed.configureError).toMatch(/外部|已有/)
    await h.service.follow('route-changed')
    await expect(h.service.configure(h.sign)).rejects.toThrow(/外部|已有/)
    expect(h.read()).toEqual(other)
    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.sign).not.toHaveBeenCalled()
    expect(h.launches).toHaveLength(0)
    h.confirm.mockResolvedValueOnce(false)
    await expect(h.service.switchSource('account', h.sign)).rejects.toThrow(/保留|取消/)
    expect(h.sign).not.toHaveBeenCalled()
    expect(h.read()).toEqual(other)
    const taken = await h.service.switchSource('account', h.sign)
    expect(taken.status).toMatchObject({ configured: true, canRestore: true })
    expect(h.sign).toHaveBeenCalledOnce()
    expect(h.read().gateway.apiKey).toBe(managedKey.key)
    const backup = fs.readdirSync(h.directory).map((name) => fs.readFileSync(path.join(h.directory, name), 'utf8')).join()
    expect(backup.length).toBeGreaterThan(0)
    h.save({ ...h.read(), userSettings: { theme: 'dark' } })
    const restarted = createAntigravityService(h.deps)
    const restored = await restarted.switchSource('restore', h.sign)
    expect(restored.status).toMatchObject({ external: true, configured: false })
    expect(restored.status.official).toBeUndefined()
    expect(restored.status.canRestore).toBeUndefined()
    expect(h.read()).toEqual({ ...other, userSettings: { theme: 'dark' } })
    expect(h.sign).toHaveBeenCalledOnce()
    for (const key of [managedKey.key, other.gateway.apiKey]) {
      expect(JSON.stringify([installed, taken, restored, h.logs, backup])).not.toContain(key)
    }
  })

  it('preserves a relay-shaped config without a matching owner, including on automatic follow', async () => {
    const unmanaged = buildAntigravityConfigBlocks({ ...writtenEnvironment, AGY_LLM_GATEWAY_API_KEY: 'fixture-unowned' })
    const h = shared(unmanaged)
    await h.service.follow('account-changed')
    expect(h.sign).not.toHaveBeenCalled()
    await expect(h.service.inspect()).resolves.toMatchObject({ external: true, configured: false })
    await expect(h.service.openDesktop(h.sign)).rejects.toThrow(/外部/)
    expect(h.read()).toEqual(unmanaged)
  })

  it.each(['unavailable', 'plaintext', 'unreadable'])('leaves external blocks and keys alone when storage is %s', async (failure) => {
    const h = shared(other)
    const cipher = h.deps.protection!.cipher
    if (failure === 'unavailable') cipher.isEncryptionAvailable = () => false
    if (failure === 'plaintext') cipher.getSelectedStorageBackend = () => 'basic_text'
    if (failure === 'unreadable') cipher.decryptString = () => { throw new Error(other.gateway.apiKey) }
    await expect(h.service.switchSource('account', h.sign)).rejects.toThrow(/备份/)
    expect(h.read()).toEqual(other)
    expect(h.sign).not.toHaveBeenCalled()
    expect(fs.existsSync(h.directory)).toBe(false)
    expect(JSON.stringify(h.logs)).not.toContain(other.gateway.apiKey)
  })

  it.each(['session', 'file'])('checks the %s again when a transient config replacement is retried', async (change) => {
    let revision = 1
    const h = shared(other, { accountRevision: () => revision })
    const rename = fs.promises.rename
    let attempts = 0
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'config.json' && ++attempts === 1) {
        if (change === 'session') revision++
        else h.save({ ...other, userSettings: { changed: true } })
        throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      }
      return rename(from, to)
    })
    try {
      await expect(h.service.switchSource('account', h.sign)).rejects.toThrow(/账号|变化/)
    } finally { spy.mockRestore() }
    expect(attempts).toBe(1)
    expect(h.sign).toHaveBeenCalledOnce()
    expect(h.read()).toEqual(change === 'file' ? { ...other, userSettings: { changed: true } } : other)
    expect(fs.readdirSync(h.directory)).toEqual([])
  })

  it('checks a queued install revision before launching the installer or provisioning a key', async () => {
    let revision = 1
    const h = harness({ overrides: {
      accountOwner: () => 'site:A', accountRevision: () => revision,
      enqueue: async (_key, task) => { revision++; return task() },
    } })
    const sign = vi.fn(resolveKey)
    await expect(h.service.install('desktop', sign)).rejects.toThrow(/账号/)
    expect(h.deps.installDesktopWindows).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(h.writes).toHaveLength(0)
  })

  it('renews neither keys nor config when the gateway has lost its menu before opening', async () => {
    const h = shared({})
    await h.service.configure(h.sign)
    h.save({ gateway: h.read().gateway })
    await expect(h.service.openDesktop(h.sign)).rejects.toThrow(/外部/)
    await expect(h.service.switchSource('official', h.sign)).rejects.toThrow(/外部/)
    expect(h.sign).toHaveBeenCalledOnce()
    expect(h.launches).toHaveLength(0)
    expect(h.read().models).toBeUndefined()
    expect(h.read().gateway.enabled).toBe(true)
  })

  it('never takes over without protected storage, even when the gateway has no models', async () => {
    const h = shared({ gateway: other.gateway }, { protection: undefined })
    await expect(h.service.switchSource('account', h.sign)).rejects.toThrow(/备份/)
    expect(h.sign).not.toHaveBeenCalled()
    expect(h.read()).toEqual({ gateway: other.gateway })
    expect((await h.service.inspect()).official).toBeUndefined()
  })

  it('checks again after confirmation, after signing, and before clearing or restoring a modified menu', async () => {
    const h = shared(other)
    h.confirm.mockImplementationOnce(async () => { h.save({ models: other.models }); return true })
    await expect(h.service.switchSource('account', h.sign)).rejects.toThrow(/变化|修改/)
    expect(h.sign).not.toHaveBeenCalled()
    h.save({})
    await h.service.inspect()
    h.sign.mockImplementationOnce(async () => { h.save(other); return managedKey })
    await expect(h.service.openDesktop(h.sign)).rejects.toThrow(/变化|修改|外部/)
    expect(h.launches).toHaveLength(0)
    expect(h.read()).toEqual(other)
    await h.service.switchSource('account', h.sign)
    const edited = { ...h.read(), models: { ...h.read().models, userField: 'keep' } }
    for (const changed of [edited, { gateway: edited.gateway }]) {
      h.save(changed)
      await h.service.follow('account-changed')
      await expect(h.service.switchSource('restore', h.sign)).rejects.toThrow()
      await expect(h.service.switchSource('official', h.sign)).rejects.toThrow()
      const status = await h.service.inspect()
      expect(status.external).toBe(true)
      expect(status.official).toBeUndefined()
      expect(h.read()).toEqual(changed)
    }
    expect(h.sign).toHaveBeenCalledTimes(2)
  })

  it('does not show Google when cleanup fails or when the file cannot be read', async () => {
    for (const readFails of [false, true]) {
      let source: AccountSourceTarget = 'account'
      const h = harness({ files: [windowsDesktop], stored: writtenEnvironment, readFails, overrides: {
        accountSource: () => source, saveAccountSource: async (next) => { source = next },
        clearSettingsFile: async () => { throw new Error('清理失败') },
      } })
      await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow()
      const status = await h.service.inspect()
      expect(status.official).toBeUndefined()
      expect(status.incomplete).toBe(true)
    }
  })

  it('drops the signed install waiting on the settings queue after account change and retries only on request', async () => {
    let owner = 'site:A'
    function latch() {
      let resolve!: () => void
      const promise = new Promise<void>((done) => { resolve = done })
      return { promise, resolve }
    }
    const waiting = latch()
    const release = latch()
    const sign = vi.fn(resolveKey)
    const h = harness({ files: [windowsDesktop], overrides: {
      accountOwner: () => owner, cachedAccountKeys: async () => owner === 'site:A' ? [managedKey.key] : ['fixture-b'],
      serializeSettingsWrite: async (task) => { waiting.resolve(); await release.promise; return task() },
    } })
    h.service.bindFollowKey(sign)
    const install = h.service.install('desktop', sign)
    await waiting.promise
    owner = 'site:B'
    await h.service.follow('account-changed')
    release.resolve()
    const result = await install
    expect(result.status.configured).toBe(false)
    expect(result.configureError).toMatch(/账号/)
    expect(sign).toHaveBeenCalledOnce()
    expect(h.writes).toHaveLength(0)
    sign.mockResolvedValueOnce({ ...managedKey, key: 'fixture-b' })
    await h.service.configure(sign)
    expect(sign).toHaveBeenCalledTimes(2)
    expect(h.writes.map((item) => item.AGY_LLM_GATEWAY_API_KEY)).toEqual(['fixture-b'])
  })

  it.each(['install', 'open', 'manual', 'follow'] as const)('rejects stale routes during %s before any write or launch', async (kind) => {
    let url = gatewayBaseUrl
    const h = harness({ files: [windowsCli], stored: { ...writtenEnvironment, AGY_LLM_GATEWAY_API_KEY: 'fixture-old' },
      overrides: { gatewayBaseUrl: () => url, accountOwner: () => 'site:A', cachedAccountKeys: async () => [managedKey.key] } })
    const sign = vi.fn(async () => { url = 'https://xm.solov.cc'; return managedKey })
    h.service.bindFollowKey(sign)
    if (kind === 'follow') await h.service.follow('account-changed')
    if (kind === 'install') expect((await h.service.install('cli', sign)).configureError).toMatch(/线路/)
    if (kind === 'manual') await expect(h.service.configure(sign)).rejects.toThrow(/线路/)
    if (kind === 'open') await expect(h.service.openCli(windowsWorkspace, sign)).rejects.toThrow(/线路/)
    expect(sign).toHaveBeenCalledOnce()
    expect(h.writes).toHaveLength(0)
    expect(h.windowsTerminals).toHaveLength(0)
  })
})

describe('createAntigravityService install', () => {
  it('does not turn a final probe exception into another Antigravity installation', async () => {
    const h = harness({ overrides: { isPlainFile: () => { throw new Error('fixture probe failed') } } })
    const result = await h.service.install('cli', resolveKey)
    expect(result.status).toMatchObject({ supported: true, incomplete: true, configured: false })
    expect(h.deps.installCli).toHaveBeenCalledTimes(1)
    expect(h.writes).toEqual([writtenEnvironment])
  })

  it('continues account setup once after a terminal PATH failure', async () => {
    const h = harness({ files: [windowsCli], overrides: { installCli: async () => ({
      version: '1.5.15', executablePath: windowsCli, source: 'bucket', userPath: 'failed',
    }) } })
    const sign = vi.fn(resolveKey)
    const result = await h.service.install('cli', sign)
    expect(result).toMatchObject({ terminalPathFailed: true, status: { cliInstalled: true, configured: true } })
    expect(result.configureError).toBeUndefined()
    expect(sign).toHaveBeenCalledTimes(1)
    expect(h.writes).toEqual([writtenEnvironment])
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

  it('does not sign or write when the initially selected address changes', async () => {
    let calls = 0
    const h = harness({ overrides: { gatewayBaseUrl: () => { calls += 1; return calls === 1 ? gatewayBaseUrl : 'https://xm.solov.cc' } } })
    const sign = vi.fn(resolveKey)
    await expect(h.service.configure(sign)).rejects.toThrow('线路')
    expect(sign).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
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

  it('waits for an announcement still going out after taking away the old environment values before starting the app', async () => {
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
    const opening = h.service.openDesktop(resolveKey)
    await vi.waitFor(() => expect(announceWindowsEnvironment).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.launches).toEqual([])
    finish()
    await expect(opening).resolves.toEqual({ opened: true })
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
        legacyKeyOwned: undefined,
        readSettingsFile: undefined,
        writeSettingsFile: undefined,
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
    let owner = 'solov:6'
    const previous = { ...managedKey, key: 'sk-previous-account-0123456789' }
    const { h, home, dotfiles } = realFilesHarness({
      accountOwner: () => owner, cachedAccountKeys: async () => [owner === 'solov:6' ? previous.key : managedKey.key],
    })
    await h.service.configure(async () => previous)
    owner = 'solov:7'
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
})

describe('createAntigravityService openCli', () => {
  it.each(['official', 'account'] as const)('discards stale login shell gateway variables for %s only in the agy launcher', async (source) => {
    const h = harness({ platform: 'darwin', files: [macCli], overrides: { accountSource: () => source } })
    await h.service.openCli(macWorkspace, resolveKey)
    expect(h.macTerminals[0].clearedEnvironmentKeys).toEqual(Object.keys(writtenEnvironment))
    expect(JSON.stringify(h.macTerminals[0])).not.toContain(managedKey.key)
    expect(h.writes).toHaveLength(source === 'official' ? 0 : 1)
  })

  it.runIf(process.platform !== 'win32' && fs.existsSync('/bin/zsh'))('runs the agy launcher after the login shell exports old gateway values', async () => {
    const h = harness({ platform: 'darwin', files: [macCli] })
    await h.service.openCli(macWorkspace, resolveKey)
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-login-'))
    try {
      const launcherPath = path.join(fs.mkdtempSync(path.join(directory, 'launch-')), 'launch.zsh')
      const script = buildMacosTerminalScript({
        ...h.macTerminals[0], launcherPath, workspace: directory, env: { HOME: directory, PATH: '/usr/bin:/bin' },
        executable: process.execPath, argv: ['-e', 'console.log(JSON.stringify(Object.keys(process.env).filter(key => key.startsWith("AGY_"))))'],
      })
      expect(script).not.toContain(managedKey.key)
      fs.writeFileSync(launcherPath, script, { mode: 0o700 })
      const inherited = Object.fromEntries(Object.keys(writtenEnvironment).map(key => [key, 'old']))
      const { stdout } = await promisify(execFile)('/bin/zsh', ['-f', launcherPath], {
        env: { HOME: directory, PATH: '/usr/bin:/bin', ...inherited, AGY_UNRELATED: 'keep' },
      })
      expect(JSON.parse(stdout.split('\n')[0])).toEqual(['AGY_UNRELATED'])
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })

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

  it('switches settings written for the other site after an account change across sites', () => {
    const history = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://api.solov.cc', AGY_LLM_GATEWAY_API_KEY: previousKey }
    expect(planAntigravityFollow(history, { gatewayBaseUrl, routeSettled: true, accountKeys: [managedKey.key] })).toEqual({
      action: 'switch-account', from: { site: 'solov-api', line: 'primary' }, to: { site: 'solov', line: 'direct' },
    })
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
        if (antigravityEnvironmentLine(values) === null) expect(plan).toEqual({ action: 'keep', reason: 'not-managed' })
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
    let latest = options.stored ?? {}
    const readSettingsFile = vi.fn(async () => {
      if (options.readFails) throw new Error('无法读取 Antigravity 的设置')
      return latest
    })
    const h = harness({
      files: [windowsCli, windowsDesktop],
      ...options,
      overrides: {
        readSettingsFile,
        writeSettingsFile: async (environment) => {
          latest = environment
          h.writes.push(environment)
          return options.writeOutcome ?? 'written'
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

  it('does not replace a previous key when ownership still cannot be confirmed after signing', async () => {
    const h = followHarness({ stored: previousEnvironment, accountKeys: async () => { throw new Error('缓存坏了') } })
    await h.service.follow('account-changed')
    expect(h.resolver).toHaveBeenCalledOnce()
    expect(h.writes).toEqual([])
    expect(h.onFollowed).not.toHaveBeenCalled()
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
    // 第一轮读取、签发前、提交前后各核一次。其间的两次通知合成一次，只读已更新的设置。
    expect(h.readSettingsFile).toHaveBeenCalledTimes(5)
    expect(h.resolver).toHaveBeenCalledOnce()
    expect(h.writes).toHaveLength(1)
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

// 0.2.25、0.2.26 把设置写在 Windows 用户环境变量、Mac 的 gateway.sh 里，它们逐项盖过设置文件（12-06 实测）：
// 升级上来以后搬进设置文件、撤掉。
describe('createAntigravityService retiring what an older version wrote', () => {
  const previousMenu = { ...writtenEnvironment, AGY_LLM_GATEWAY_MODELS: 'gemini-3.8-flash,gemini-4-argon,gemini-4-carbon,gemini-4-hydrogen,gemini-4-neon,gemini-4-neon-max' }
  const ownGateway: AntigravityEnvironmentValues = { ...writtenEnvironment, AGY_LLM_GATEWAY_URL: 'https://gateway.example.com' }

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
    await expect(existing.service.configure(resolveKey)).rejects.toThrow(/外部/)
    expect(existing.legacyClears).toEqual([previousMenu])
    expect(existing.writes).toEqual([])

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
      stored: writtenEnvironment,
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

  it('keeps an external gateway when legacy removal fails and retries cleanup only on request', async () => {
    const clearWindowsEnvironment = vi.fn(async () => { throw new Error('无法确认 Antigravity 的连接设置是否已撤除，请重试') })
    const h = harness({ files: [windowsDesktop], legacy: previousMenu, stored: ownGateway, overrides: { clearWindowsEnvironment } })
    await h.service.inspect()
    await vi.waitFor(() => expect(clearWindowsEnvironment).toHaveBeenCalledTimes(1))
    await h.service.inspect()
    expect(clearWindowsEnvironment).toHaveBeenCalledTimes(1)
    await expect(h.service.configure(resolveKey)).rejects.toThrow(/外部/)
    expect(clearWindowsEnvironment).toHaveBeenCalledTimes(2)
    expect(h.writes).toEqual([])
    expect(h.logs.filter((entry) => entry.event === 'antigravity.settings.legacy-failed')).toHaveLength(2)
  })

  it('refuses to call the switch back to the Google account done while the old values are still there', async () => {
    const h = harness({
      files: [windowsDesktop],
      legacy: writtenEnvironment,
      overrides: {
        accountSource: () => 'official',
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
      if (stored === ownGateway) {
        await expect(h.service.switchSource('official', resolveKey)).rejects.toThrow(/外部/)
        await expect(h.service.inspect()).resolves.toMatchObject({ external: true, configured: false })
      } else await expect(h.service.switchSource('official', resolveKey)).resolves.toMatchObject({ status: { official: true } })
      expect(h.clears).toEqual([])
      expect(h.stored()).toEqual(stored)
    }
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

  it('reports an incomplete switch on both cards when a managed gateway remains', async () => {
    const h = officialHarness({ files: [windowsCli, windowsDesktop], stored: writtenEnvironment })
    await expect(h.service.inspect()).resolves.toEqual({ supported: true, cliInstalled: true, desktopInstalled: true, configured: false, incomplete: true })
    expect(h.reads.count).toBe(1)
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
    await expect(own.service.openCli(windowsWorkspace, resolveKey)).rejects.toThrow(/外部/)
    expect(own.clears).toEqual([])
    expect(own.stored()).toEqual(ownGateway)
    expect(own.windowsTerminals).toEqual([])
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
