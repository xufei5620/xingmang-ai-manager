import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildClaudeRetainedVersionFilesCommand } from './claude-native-uninstall'
import { cliExitHintLines } from './cli-exit-hint'
import { buildCodexAppxElevationScript, buildCodexAppxUacBrokerScript } from './codex-desktop-appx'
import {
  buildNodeRuntimeElevatedInstallScript,
  buildNodeRuntimeInstallPlan,
  buildNodeRuntimeUacBrokerScript,
} from './node-runtime'
import {
  assertTrustedElevatedCliCommand,
  buildCliLaunchPlan,
  buildUnelevatedCommandScript,
  buildWindowsCliLaunchOutput,
  buildWindowsTokenElevationProbeScript,
  decodeWindowsPowerShellCommand,
  describeWindowsCliLaunchError,
  encodeWindowsPowerShellCommand,
  escapePowerShellWildcard,
  inspectCurrentWindowsIntegrityRid,
  inspectCurrentWindowsProcessHighIntegrity,
  inspectWindowsElevationCapability,
  inspectCurrentWindowsTokenElevationType,
  launchUnelevatedCommandWindow,
  parseWindowsElevationCapability,
  parseWindowsMandatoryLabelRid,
  parseWindowsTokenElevationType,
  parseStartedWindowsProcessId,
  parseWindowsCliLaunchCause,
  powerShellLiteral,
  classifyWindowsExecutionProbeFailure,
  createCurrentWindowsTokenGroupsReader,
  describeWindowsExecutionProbeFailure,
  resolveWindowsCliExecutionMode,
  resolveWindowsCliExecutionModeDetailed,
  resolveWindowsPowerShellExecutable,
  windowsElevationCancelledMessage,
  windowsElevationDeniedMessage,
  windowsPowerShellCandidates,
  windowsPowerShellExecutable,
  windowsStandardAccountAdvice,
  type WindowsAdministratorProbeOptions,
} from './windows-elevation'
import { scanPowerShell, unbalancedBracket } from './powershell-script-scan.test-support'
import { setRelocatedFolderPolicy } from './relocated-folders'
import { canCreateSymbolicLink } from './symlink-capability.test-support'
import type { WindowsMachinePaths } from './windows-machine-paths'

const testMachinePaths: WindowsMachinePaths = {
  systemRoot: 'D:\\Windows',
  system32: 'D:\\Windows\\System32',
  programFiles: 'D:\\Program Files',
  programFilesX86: 'D:\\Program Files (x86)',
  programData: 'D:\\ProgramData',
}
const testPowerShell = 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

describe('Windows CLI launch', () => {
  it('uses same-user execution for confirmed non-admin packaged and development processes', async () => {
    const nonAdminProbe = vi.fn(async () => false)
    await expect(resolveWindowsCliExecutionMode({
      isPackaged: false,
      platform: 'win32',
      probeAdministrator: nonAdminProbe,
    })).resolves.toBe('same-user')
    expect(nonAdminProbe).toHaveBeenCalledOnce()

    const packagedProbe = vi.fn(async () => false)
    await expect(resolveWindowsCliExecutionMode({
      isPackaged: true,
      platform: 'win32',
      probeAdministrator: packagedProbe,
    })).resolves.toBe('same-user')
    expect(packagedProbe).toHaveBeenCalledOnce()
  })

  it('uses the restrictive boundary for confirmed elevated tokens but not for an unanswered probe', async () => {
    await expect(resolveWindowsCliExecutionMode({
      isPackaged: true,
      platform: 'win32',
      probeAdministrator: async () => true,
    })).resolves.toBe('trusted-only')

    // Nothing was learned about the token, so the app is treated as the ordinary
    // user it almost always is (product decision, 2026-09-23).
    await expect(resolveWindowsCliExecutionMode({
      isPackaged: false,
      platform: 'win32',
      probeAdministrator: async () => { throw new Error('probe failed') },
    })).resolves.toBe('same-user')
  })

  it('treats an unanswered probe as an ordinary user and reports why it failed and how long it took', async () => {
    let clock = 1_000
    const blocked = Object.assign(new Error('Command failed: powershell.exe -Command Add-Type ...'), {
      code: 1,
      stderr: "Add-Type : Cannot add type. Compilation errors occurred.\r\nAt line:2 char:1",
    })
    await expect(resolveWindowsCliExecutionModeDetailed({
      isPackaged: true,
      platform: 'win32',
      now: () => clock,
      probeElevationType: async () => {
        clock += 2_500
        throw blocked
      },
    })).resolves.toEqual({
      mode: 'same-user',
      elapsedMs: 2_500,
      probeFailure: {
        reason: 'blocked',
        detail: 'Add-Type : Cannot add type. Compilation errors occurred. At line:2 char:1',
      },
    })

    await expect(resolveWindowsCliExecutionModeDetailed({
      isPackaged: true,
      platform: 'win32',
      probeElevationType: async () => 'limited',
    })).resolves.toMatchObject({ mode: 'same-user' })
    const succeeded = await resolveWindowsCliExecutionModeDetailed({
      isPackaged: true,
      platform: 'win32',
      probeElevationType: async () => 'full',
    })
    expect(succeeded).toMatchObject({ mode: 'trusted-only' })
    expect(succeeded.probeFailure).toBeUndefined()
  })

  it('reads the mandatory label SID from whoami output whatever language the group names are in', () => {
    const medium = [
      '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
      '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"',
      '"Mandatory Label\\中等强制级别","标签","S-1-16-8192",""',
    ].join('\r\n')
    expect(parseWindowsMandatoryLabelRid(medium)).toBe(8192)
    expect(parseWindowsMandatoryLabelRid('"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""')).toBe(12288)
    // No label, or more than one, is not an answer.
    expect(parseWindowsMandatoryLabelRid('"Everyone","Well-known group","S-1-1-0",""')).toBeNull()
    expect(parseWindowsMandatoryLabelRid('"x","Label","S-1-16-8192",""\r\n"S-1-16-4096","Alias","S-1-5-21-1",""')).toBeNull()
    // Only a whole quoted field counts, not a SID-looking piece of a name.
    expect(parseWindowsMandatoryLabelRid('"Mandatory Label\\S-1-16-8192 lookalike","Label","S-1-16-12288",""')).toBe(12288)
  })

  it('answers same-user from a below-High integrity label without running the slow elevation probe', async () => {
    const probeElevationType = vi.fn(async () => 'full' as const)
    await expect(resolveWindowsCliExecutionModeDetailed({
      isPackaged: true,
      platform: 'win32',
      probeIntegrityRid: async () => 8192,
      probeElevationType,
    })).resolves.toMatchObject({ mode: 'same-user' })
    expect(probeElevationType).not.toHaveBeenCalled()
  })

  it('leaves High integrity and an unreadable label to the elevation probe', async () => {
    const cases = [
      { probeIntegrityRid: async () => 12288, failedMode: 'trusted-only' },
      { probeIntegrityRid: async () => 16384, failedMode: 'trusted-only' },
      { probeIntegrityRid: async () => null, failedMode: 'same-user' },
      { probeIntegrityRid: async () => { throw new Error('whoami failed') }, failedMode: 'same-user' },
    ] as const
    for (const { probeIntegrityRid, failedMode } of cases) {
      await expect(resolveWindowsCliExecutionModeDetailed({
        isPackaged: true, platform: 'win32', probeIntegrityRid, probeElevationType: async () => 'full',
      })).resolves.toMatchObject({ mode: 'trusted-only' })
      // The built-in Administrator with a default token stays same-user, as before.
      await expect(resolveWindowsCliExecutionModeDetailed({
        isPackaged: true, platform: 'win32', probeIntegrityRid, probeElevationType: async () => 'default',
      })).resolves.toMatchObject({ mode: 'same-user' })
      const failed = await resolveWindowsCliExecutionModeDetailed({
        isPackaged: true,
        platform: 'win32',
        probeIntegrityRid,
        probeElevationType: async () => { throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }) },
      })
      // A label already read as High keeps the strict fallback; with nothing
      // known at all the failure answers same-user.
      expect(failed).toMatchObject({ mode: failedMode, probeFailure: { reason: 'timeout' } })
    }
  })

  it('says whether the process runs at High integrity whenever the label was read', async () => {
    // 已知19：自带 Administrator（默认令牌、High）照旧 same-user，但界面要知道装东西不会弹授权窗口。
    const cases = [
      { probeIntegrityRid: async () => 8192, highIntegrity: false },
      { probeIntegrityRid: async () => 12288, highIntegrity: true },
      { probeIntegrityRid: async () => 16384, highIntegrity: true },
    ] as const
    for (const { probeIntegrityRid, highIntegrity } of cases) {
      await expect(resolveWindowsCliExecutionModeDetailed({
        isPackaged: true, platform: 'win32', probeIntegrityRid, probeElevationType: async () => 'default',
      })).resolves.toMatchObject({ mode: 'same-user', highIntegrity })
      await expect(resolveWindowsCliExecutionModeDetailed({
        isPackaged: true,
        platform: 'win32',
        probeIntegrityRid,
        probeElevationType: async () => { throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }) },
      })).resolves.toMatchObject({ highIntegrity })
    }
    // Nothing read, nothing claimed: the renderer keeps the old sentence.
    for (const probeIntegrityRid of [async () => null, async () => { throw new Error('whoami failed') }]) {
      const resolution = await resolveWindowsCliExecutionModeDetailed({
        isPackaged: true, platform: 'win32', probeIntegrityRid, probeElevationType: async () => 'full',
      })
      expect(resolution).not.toHaveProperty('highIntegrity')
    }
    expect(await resolveWindowsCliExecutionModeDetailed({ isPackaged: true, platform: 'darwin' })).not.toHaveProperty('highIntegrity')
  })

  it.runIf(process.platform === 'win32')('reads the integrity label of the real process token', async () => {
    const rid = await inspectCurrentWindowsIntegrityRid()
    expect(rid).not.toBeNull()
    expect(rid).toBeGreaterThanOrEqual(4096)
  })

  it('classifies probe failures without reading the echoed command line', () => {
    // execFile's message repeats the whole script, which itself mentions Add-Type.
    const echoOnly = Object.assign(new Error('Command failed: powershell.exe Add-Type TokenElevationType'), { code: 3 })
    expect(classifyWindowsExecutionProbeFailure(echoOnly)).toEqual({ reason: 'failed', detail: 'code=3' })

    const timedOut = Object.assign(new Error('Command failed: powershell.exe Add-Type'), {
      killed: true,
      signal: 'SIGTERM',
      stderr: '',
    })
    expect(classifyWindowsExecutionProbeFailure(timedOut)).toEqual({ reason: 'timeout', detail: 'signal=SIGTERM' })

    const missing = Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' })
    expect(classifyWindowsExecutionProbeFailure(missing).reason).toBe('powershell-unavailable')
    expect(classifyWindowsExecutionProbeFailure(
      new Error('未找到可用的系统 PowerShell；请启用 Windows PowerShell'),
    ).reason).toBe('powershell-unavailable')

    const constrained = Object.assign(new Error('Command failed'), {
      stderr: 'Cannot invoke method. Method invocation is supported only on core types in this language mode.',
    })
    expect(classifyWindowsExecutionProbeFailure(constrained).reason).toBe('blocked')
    expect(classifyWindowsExecutionProbeFailure(Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })).reason)
      .toBe('blocked')

    expect(classifyWindowsExecutionProbeFailure(new Error('无法确认当前 Windows 进程的令牌提升类型')).reason)
      .toBe('unexpected-output')
    expect(classifyWindowsExecutionProbeFailure(Object.assign(new Error('Command failed'), {
      stderr: 'GetTokenInformation(TokenElevationType) failed: 5',
    })).reason).toBe('failed')
    expect(classifyWindowsExecutionProbeFailure('boom')).toEqual({ reason: 'failed', detail: 'boom' })
  })

  it('bounds the logged detail', () => {
    const noisy = Object.assign(new Error('Command failed'), { stderr: 'x'.repeat(5_000) })
    expect(classifyWindowsExecutionProbeFailure(noisy).detail).toHaveLength(300)
  })

  it('describes every failure reason in plain words without technical terms', () => {
    for (const reason of ['timeout', 'powershell-unavailable', 'blocked', 'unexpected-output', 'failed'] as const) {
      const text = describeWindowsExecutionProbeFailure(reason)
      expect(text.length).toBeGreaterThan(0)
      expect(text).not.toMatch(/PowerShell|Add-Type|SID|管理员组|AppData|令牌/)
    }
  })

  it('distinguishes explicit UAC elevation from built-in Administrator default tokens', async () => {
    await expect(resolveWindowsCliExecutionMode({
      isPackaged: true,
      platform: 'win32',
      probeElevationType: async () => 'full',
    })).resolves.toBe('trusted-only')
    await expect(resolveWindowsCliExecutionMode({
      isPackaged: true,
      platform: 'win32',
      probeElevationType: async () => 'limited',
    })).resolves.toBe('same-user')
    await expect(resolveWindowsCliExecutionMode({
      isPackaged: true,
      platform: 'win32',
      probeElevationType: async () => 'default',
    })).resolves.toBe('same-user')

    expect(parseWindowsTokenElevationType(' default\r\n')).toBe('default')
    expect(parseWindowsTokenElevationType('FULL')).toBe('full')
    expect(parseWindowsTokenElevationType('unknown')).toBeNull()
  })

  // This used to start the real Windows PowerShell and compile the Add-Type below through csc.exe,
  // twice if the first try failed, and on a busy runner even that kept failing (#511). What it
  // pinned is what the probe hands PowerShell and how the answer is read; both are checked here on
  // every platform without starting a process.
  it('hands system PowerShell the probe through a trusted environment and reads its answer', async () => {
    const calls: Array<{ executable: string; argv: string[]; options: { env: NodeJS.ProcessEnv; timeoutMs: number; maxOutputBytes: number } }> = []
    const value = await inspectCurrentWindowsTokenElevationType({
      platform: 'win32',
      env: { SystemRoot: 'D:\\Windows', NODE_OPTIONS: '--require C:\\Users\\tester\\evil.js', PATH: 'C:\\Users\\tester\\bin' },
      machinePaths: testMachinePaths,
      resolvePowerShell: () => testPowerShell,
      run: async (executable, argv, options) => {
        calls.push({ executable, argv, options })
        return 'limited\r\n'
      },
    })

    expect(value).toBe('limited')
    expect(calls).toHaveLength(1)
    expect(calls[0].executable).toBe(testPowerShell)
    expect(calls[0].argv).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', buildWindowsTokenElevationProbeScript()])
    expect(calls[0].options.env.NODE_OPTIONS).toBeUndefined()
    expect(calls[0].options).toMatchObject({ timeoutMs: 15_000, maxOutputBytes: 64 * 1024 })
  })

  it('refuses an answer it cannot read and passes a failed probe through unchanged', async () => {
    const options = { platform: 'win32' as const, env: {}, machinePaths: testMachinePaths, resolvePowerShell: () => testPowerShell }
    await expect(inspectCurrentWindowsTokenElevationType({ ...options, run: async () => 'elevated' }))
      .rejects.toThrow('无法确认当前 Windows 进程的令牌提升类型')
    const refused = new Error('spawn EPERM')
    await expect(inspectCurrentWindowsTokenElevationType({ ...options, run: async () => { throw refused } }))
      .rejects.toBe(refused)
  })

  it('answers default without asking PowerShell anywhere but Windows', async () => {
    const run = vi.fn(async () => 'full')
    await expect(inspectCurrentWindowsTokenElevationType({ platform: 'darwin', run })).resolves.toBe('default')
    expect(run).not.toHaveBeenCalled()
  })

  it('asks for TokenElevationType and maps each of its values onto the parser', () => {
    const script = buildWindowsTokenElevationProbeScript()
    // TOKEN_INFORMATION_CLASS: TokenElevationType is 18, and it answers one 4-byte DWORD.
    expect(script).toContain('GetTokenInformation($identity.Token, 18, [ref]$elevationType, 4, [ref]$returnLength)')
    // TOKEN_ELEVATION_TYPE: 1 Default, 2 Full, 3 Limited; anything else must fail, not guess.
    const mapped = [...script.matchAll(/^ {2}(\d) \{ "(\w+)" \}$/gm)].map(([, value, name]) => [Number(value), parseWindowsTokenElevationType(name)])
    expect(mapped).toEqual([[1, 'default'], [2, 'full'], [3, 'limited']])
    expect(script).toMatch(/default \{ throw "Unexpected TokenElevationType: \$elevationType" \}/)
    expect(script.startsWith("$ErrorActionPreference = 'Stop'")).toBe(true)
  })

  it('leaves PowerShell a probe whose here-string and brackets close', () => {
    const script = buildWindowsTokenElevationProbeScript()
    const lines = script.split('\n')
    // A here-string opens at the end of its line and closes only at the start of one.
    const opener = lines.findIndex((line) => line.endsWith("@'"))
    const closer = lines.findIndex((line) => line === "'@")
    expect(opener).toBeGreaterThanOrEqual(0)
    expect(closer).toBeGreaterThan(opener)
    const typeDefinition = lines.slice(opener + 1, closer).join('\n')
    expect(unbalancedBracket(typeDefinition)).toBeNull()
    expect(typeDefinition).toContain('[DllImport("advapi32.dll", SetLastError = true)]')

    // Outside the here-string the text is ordinary PowerShell, so the #454 scanner applies.
    const outside = [...lines.slice(0, opener), 'Add-Type -TypeDefinition $typeDefinition', ...lines.slice(closer + 1)].join('\n')
    const scan = scanPowerShell(outside)
    expect(scan.unterminated).toBe(false)
    expect(unbalancedBracket(scan.code)).toBeNull()
  })

  it.runIf(process.platform === 'win32')('asks the system PowerShell resolver when nothing is injected', async () => {
    const run = vi.fn(async (_executable: string, _argv: string[]) => 'default')
    await expect(inspectCurrentWindowsTokenElevationType({ run })).resolves.toBe('default')
    expect(run.mock.calls[0][0]).toBe(resolveWindowsPowerShellExecutable())
  })

  it('round-trips PowerShell scripts through UTF-16LE EncodedCommand', () => {
    const script = `$env:TERM = 'xterm-256color'; Write-Host '星芒AI'`
    expect(decodeWindowsPowerShellCommand(encodeWindowsPowerShellCommand(script))).toBe(script)
  })

  it('escapes PowerShell single-quoted literals', () => {
    expect(powerShellLiteral(`C:\\Users\\O'Brien\\work & more`))
      .toBe(`'C:\\Users\\O''Brien\\work & more'`)
  })

  it('resolves PowerShell from the Windows system root instead of PATH', () => {
    expect(windowsPowerShellExecutable({ SystemRoot: 'E:\\attacker' }, testMachinePaths))
      .toBe(testPowerShell)
  })

  it('never uses a PowerShell executable injected through PATH', () => {
    const candidates = windowsPowerShellCandidates({
      SystemRoot: 'D:\\Windows',
      ProgramFiles: 'D:\\Program Files',
      PATH: 'C:\\Users\\tester\\bin',
    }, 'win32', testMachinePaths)

    expect(candidates).toEqual([
      'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      'D:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'D:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe',
    ])
    expect(candidates.join(';')).not.toContain('Users\\tester')
    expect(candidates).not.toContain('powershell.exe')
  })

  it('falls back to machine-level PowerShell 7 when Windows PowerShell is missing', () => {
    const resolved = resolveWindowsPowerShellExecutable({
      platform: 'win32',
      env: {
        SystemRoot: 'D:\\Windows',
        ProgramFiles: 'D:\\Program Files',
        PATH: 'C:\\Users\\tester\\bin',
      },
      isFile: (candidate) => candidate.endsWith('\\pwsh.exe'),
      isTrustedPath: () => true,
      machinePaths: testMachinePaths,
    })

    expect(resolved).toBe('D:\\Program Files\\PowerShell\\7\\pwsh.exe')
  })

  it('reports an actionable error when no machine-level PowerShell exists', () => {
    expect(() => resolveWindowsPowerShellExecutable({
      platform: 'win32',
      env: { SystemRoot: 'D:\\Windows', ProgramFiles: 'D:\\Program Files' },
      isFile: () => false,
      machinePaths: testMachinePaths,
    })).toThrow('未找到可用的系统 PowerShell')
  })

  it('rejects user-writable or unresolved absolute CLI targets before elevation', () => {
    const command = {
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      argv: ['C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\tool\\cli.js'],
    }
    expect(() => assertTrustedElevatedCliCommand(command, 'Codex CLI', {
      isUserWritableResolvedPath: (candidate) => candidate.includes('\\Users\\'),
    })).toThrow('CLI 脚本或绝对路径参数位于用户可写目录')
    expect(() => assertTrustedElevatedCliCommand({ executable: 'node.exe', argv: [] }, 'Codex CLI'))
      .toThrow('运行时不是绝对路径')
  })

  it('builds a same-user PowerShell plan without RunAs or raw argv interpolation', () => {
    const request = {
      executable: `C:\\Tools & More\\O'Brien\\codex.cmd`,
      argv: [`C:\\Tools & More\\O'Brien\\cli.js`, '--flag', `value & 'quoted'`],
      workspace: `C:\\Work & Test\\O'Brien`,
      title: `Codex CLI & 'User'`,
    }
    const plan = buildCliLaunchPlan(request, testPowerShell)

    expect(plan).toMatchObject({
      executable: testPowerShell,
      cwd: request.workspace,
      windowsHide: true,
    })
    expect(plan.argv).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      expect.any(String),
    ])
    expect(plan.argv.join(' ')).not.toContain(request.executable)
    expect(plan.argv.join(' ')).not.toContain(request.workspace)
    expect(plan.argv.join(' ')).not.toContain(request.title)

    const brokerScript = decodeWindowsPowerShellCommand(plan.argv.at(-1)!)
    const innerCommand = brokerScript.match(/'-EncodedCommand', '([^']+)'/)?.[1]
    expect(innerCommand).toBeTruthy()
    const terminalScript = decodeWindowsPowerShellCommand(innerCommand!)
    expect(brokerScript).toContain('Start-Process')
    expect(brokerScript).toContain('-WindowStyle Normal')
    expect(brokerScript).toContain('-PassThru')
    expect(brokerScript).not.toContain('-Verb RunAs')
    expect(terminalScript).toContain(`Set-Location -LiteralPath 'C:\\Work & Test\\O''Brien'`)
    expect(terminalScript).toContain(`& 'C:\\Tools & More\\O''Brien\\codex.cmd'`)
    expect(terminalScript).toContain(`'C:\\Tools & More\\O''Brien\\cli.js' '--flag' 'value & ''quoted'''`)
    expect(terminalScript).toContain(`WindowTitle = 'Codex CLI & ''User'''`)
    expect(terminalScript).not.toContain('-Verb RunAs')
    expect(plan.executable.toLowerCase()).not.toBe('powershell.exe')
    expect(`${plan.executable} ${terminalScript}`.toLowerCase()).not.toContain('wt.exe')
  })

  it('switches the visible terminal to UTF-8 before the CLI starts', () => {
    const plan = buildCliLaunchPlan({
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      argv: ['C:\\ProgramData\\XingMangAI\\Cli\\node_modules\\tool\\cli.js'],
      workspace: 'C:\\Work',
      title: 'Claude Code',
    }, testPowerShell)

    const brokerScript = decodeWindowsPowerShellCommand(plan.argv.at(-1)!)
    const innerCommand = brokerScript.match(/'-EncodedCommand', '([^']+)'/)?.[1]
    const terminalScript = decodeWindowsPowerShellCommand(innerCommand!)

    expect(terminalScript).toContain('$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)')
    expect(terminalScript).toContain('[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)')
    // A console that refuses the code page must not keep the CLI from starting.
    expect(terminalScript).toMatch(/try \{[^}]*\} catch \{ \}/)
    // chcp would be a PATH lookup for a system executable inside a window that
    // can carry an elevated token; the .NET setters already switch the code page.
    expect(terminalScript).not.toMatch(/\bchcp\b/i)
    expect(terminalScript.indexOf('UTF8Encoding')).toBeLessThan(terminalScript.indexOf('Set-Location'))
    expect(terminalScript.indexOf('UTF8Encoding')).toBeLessThan(terminalScript.indexOf('node.exe'))
  })

  it('switches the hidden launch broker to UTF-8 output before Start-Process can fail', () => {
    const plan = buildCliLaunchPlan({
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      workspace: 'C:\\Work',
      title: 'Claude Code',
    }, testPowerShell)
    const brokerScript = decodeWindowsPowerShellCommand(plan.argv.at(-1)!)

    // launchCliPowerShell reads the broker's errors as UTF-8.
    const utf8 = brokerScript.indexOf('$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)')
    expect(utf8).toBeGreaterThan(-1)
    expect(utf8).toBeLessThan(brokerScript.indexOf('$ErrorActionPreference = "Stop"'))
    expect(utf8).toBeLessThan(brokerScript.indexOf('Start-Process'))
    // A console that refuses the code page must not keep the terminal from opening.
    expect(brokerScript).toMatch(/^try \{ \$OutputEncoding = [^}]*\} catch \{ \}; /)
    expect(brokerScript).not.toMatch(/\bchcp\b/i)
  })

  // D74：窗口只说终端能显示颜色；强制上色的两项会让 AI 跑的命令接管道也输出颜色控制码。
  it('advertises colour support in the terminal without forcing colours into piped output', () => {
    const plan = buildCliLaunchPlan({
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      argv: ['C:\\ProgramData\\XingMangAI\\Cli\\node_modules\\tool\\cli.js'],
      workspace: 'C:\\Work',
      title: 'Claude Code',
    }, testPowerShell)
    const terminalScript = decodeTerminalScript(decodeWindowsPowerShellCommand(plan.argv.at(-1)!))
    const launch = terminalScript.indexOf("& 'C:\\Program Files\\nodejs\\node.exe'")

    for (const statement of [
      "$env:TERM = 'xterm-256color'",
      "$env:COLORTERM = 'truecolor'",
      "$env:CLICOLOR = '1'",
      'Remove-Item Env:FORCE_COLOR -ErrorAction SilentlyContinue',
      'Remove-Item Env:CLICOLOR_FORCE -ErrorAction SilentlyContinue',
      'Remove-Item Env:NO_COLOR -ErrorAction SilentlyContinue',
    ]) {
      const index = terminalScript.indexOf(statement)
      expect(index).toBeGreaterThan(-1)
      expect(index).toBeLessThan(launch)
    }
    expect(terminalScript).not.toMatch(/\$env:FORCE_COLOR\s*=/i)
    expect(terminalScript).not.toMatch(/\$env:CLICOLOR_FORCE\s*=/i)
  })

  it('escapes wildcard characters in the folder for -WorkingDirectory only', () => {
    const workspace = 'D:\\[2024]课程资料\\毕业设计[最终版]\\O\'Brien`s'
    const plan = buildCliLaunchPlan({
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      argv: ['C:\\ProgramData\\XingMangAI\\Cli\\node_modules\\tool\\cli.js'],
      workspace,
      title: 'Claude Code',
    }, testPowerShell)
    const brokerScript = decodeWindowsPowerShellCommand(plan.argv.at(-1)!)
    const terminalScript = decodeTerminalScript(brokerScript)

    expect(brokerScript).toContain(
      "-WorkingDirectory 'D:\\`[2024`]课程资料\\毕业设计`[最终版`]\\O''Brien``s' -WindowStyle Normal",
    )
    // The broker's own folder and the terminal's Set-Location take it literally.
    expect(plan.cwd).toBe(workspace)
    expect(terminalScript).toContain("Set-Location -LiteralPath 'D:\\[2024]课程资料\\毕业设计[最终版]\\O''Brien`s'")
    expect(terminalScript).not.toContain('`[')
  })

  it('writes only the cause back when the terminal cannot be started', () => {
    const plan = buildCliLaunchPlan({
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      workspace: 'D:\\{草稿} [1]\\O\'Brien',
      title: 'Claude Code',
    }, testPowerShell)
    const brokerScript = decodeWindowsPowerShellCommand(plan.argv.at(-1)!)

    // Left to PowerShell, the failure would come back as CLIXML with the failing line of
    // script attached. The catch writes $_ alone and still exits 1, so the launch fails.
    expect(brokerScript.indexOf('try { $process = Start-Process ')).toBeGreaterThan(brokerScript.indexOf('$ErrorActionPreference = "Stop"'))
    expect(brokerScript.endsWith(
      '; [Console]::Out.WriteLine($process.Id) } catch { [Console]::Error.WriteLine($_.ToString()); exit 1 }',
    )).toBe(true)
    const scan = scanPowerShell(brokerScript)
    expect(scan.unterminated).toBe(false)
    expect(unbalancedBracket(scan.code)).toBeNull()
  })

  it('tells the user what to do next once the CLI exits, keeping the window open', () => {
    const plan = buildCliLaunchPlan({
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      argv: ['C:\\ProgramData\\XingMangAI\\Cli\\node_modules\\tool\\cli.js'],
      workspace: 'C:\\Work',
      title: 'Claude Code',
    }, testPowerShell)

    const brokerScript = decodeWindowsPowerShellCommand(plan.argv.at(-1)!)
    expect(brokerScript).toContain("'-NoExit'")
    const innerCommand = brokerScript.match(/'-EncodedCommand', '([^']+)'/)?.[1]
    const terminalScript = decodeWindowsPowerShellCommand(innerCommand!)

    const launch = terminalScript.indexOf("& 'C:\\Program Files\\nodejs\\node.exe'")
    const exitCheck = terminalScript.indexOf('if ($LASTEXITCODE -eq 0) {')
    const otherwise = terminalScript.indexOf('} else {')
    expect(launch).toBeGreaterThan(-1)
    expect(exitCheck).toBeGreaterThan(launch)
    expect(otherwise).toBeGreaterThan(exitCheck)
    for (const line of cliExitHintLines.normal) {
      const index = terminalScript.indexOf(`Write-Host '${line}' -ForegroundColor Cyan`)
      expect(index).toBeGreaterThan(exitCheck)
      expect(index).toBeLessThan(otherwise)
    }
    for (const line of cliExitHintLines.unexpected) {
      expect(terminalScript.indexOf(`Write-Host '${line}' -ForegroundColor Yellow`)).toBeGreaterThan(otherwise)
    }
    expect(terminalScript.trimEnd().endsWith('}')).toBe(true)
  })

  it('uses the resolved absolute PowerShell 7 path directly', () => {
    const powershell = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const plan = buildCliLaunchPlan({
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      argv: ['C:\\ProgramData\\XingMangAI\\Cli\\npm\\node_modules\\tool\\cli.js'],
      workspace: 'C:\\Work & Test',
      title: 'Codex CLI',
    }, powershell)

    expect(plan.executable).toBe(powershell)
    expect(plan.argv.slice(0, 3)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive'])
  })

  it('accepts only a positive process id from the visible terminal broker', () => {
    expect(parseStartedWindowsProcessId('48364\r\n')).toBe(48364)
    expect(parseStartedWindowsProcessId('\r\n48364\r\n')).toBe(48364)
    expect(parseStartedWindowsProcessId('0\r\n')).toBeNull()
    expect(parseStartedWindowsProcessId('started\r\n')).toBeNull()
  })

  it.each([
    [{ code: 'ENOENT', message: 'spawn failed' }, '系统 PowerShell 启动文件不存在'],
    [{ code: 'EACCES', message: 'spawn failed' }, 'Windows 拒绝访问 PowerShell 或项目文件夹'],
    [{ message: 'The directory name is invalid' }, '项目文件夹已失效或无法访问'],
  ])('classifies Windows CLI launch failures', (error, expected) => {
    expect(describeWindowsCliLaunchError(error)).toContain(expected)
  })

  // What execFile hands back when the broker exits 1: the command line, then stderr.
  const brokerCommandLine = `C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${'JABPAHUAdABwAHUAdAA'.repeat(8)}=`
  function brokerFailure(stderr: string, fields: Record<string, unknown> = { code: 1, killed: false, signal: null }) {
    return Object.assign(new Error(`Command failed: ${brokerCommandLine}\n${stderr}`), { ...fields, cmd: brokerCommandLine, stdout: '', stderr })
  }
  const unrecognizedCause = '此命令由于以下错误而无法运行: 指定的程序不是有效的 Win32 应用程序。'
  // How the host writes errors to a redirected stderr: one <S S="Error"> per line of the error
  // view, and the header on its own as soon as it has anything to report.
  function clixmlDocument(body: string, writtenBeforeTheXml = ''): string {
    return `#< CLIXML\r\n${writtenBeforeTheXml}<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">${body}</Objs>`
  }
  function clixml(lines: readonly string[]): string {
    return clixmlDocument(lines.map((line) => `<S S="Error">${line}_x000D__x000A_</S>`).join(''))
  }
  // What PowerShell reports while it prepares modules, as the host serializes it.
  const progressRecord = '<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T><T>System.Object</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD> </SD></PR></MS></Obj>'
  const powerShellPath = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  // What execFile hands back when PowerShell cannot be started at all.
  function spawnFailure(code: string) {
    return Object.assign(new Error(`spawn ${powerShellPath} ${code}`), {
      code, syscall: `spawn ${powerShellPath}`, path: powerShellPath, cmd: brokerCommandLine, stdout: '', stderr: '',
    })
  }

  it('shows a failed launch by its cause alone, without the command line', () => {
    const message = describeWindowsCliLaunchError(brokerFailure(`${unrecognizedCause}\r\n`))
    expect(message).toBe(`Windows 无法启动 PowerShell：${unrecognizedCause}`)
    expect(message).not.toContain('Command failed')
    expect(message).not.toContain('EncodedCommand')
  })

  it('still recognizes the cause once it is read from stderr alone', () => {
    expect(describeWindowsCliLaunchError(brokerFailure('此命令由于以下错误而无法运行: 目录名称无效。\r\n')))
      .toBe('项目文件夹已失效或无法访问，请重新选择项目文件夹')
    expect(describeWindowsCliLaunchError(brokerFailure('This command cannot be run due to the error: Access is denied.\r\n')))
      .toBe('Windows 拒绝访问 PowerShell 或项目文件夹，请检查文件夹权限后重试')
  })

  it('still says why PowerShell could not be started, though execFile attaches an empty stderr', () => {
    expect(describeWindowsCliLaunchError(spawnFailure('ENOENT')))
      .toBe('系统 PowerShell 启动文件不存在或已被移除，请修复 Windows PowerShell 或安装 PowerShell 7')
    // 英文原话不上屏，只在 terminal.failed 那条日志里（#1100 第1条）。
    expect(describeWindowsCliLaunchError(spawnFailure('EMFILE')))
      .toBe('Windows 未能启动 PowerShell，原因已记录到运行日志。')
  })

  it('sends a launch that ended without a cause to the log, not to the command line', () => {
    // The broker ran past its limit and was stopped: nothing on stderr to quote.
    const timedOut = brokerFailure('', { code: null, killed: true, signal: 'SIGTERM' })
    expect(describeWindowsCliLaunchError(timedOut)).toBe('Windows 未能启动 PowerShell，原因已记录到运行日志。')
    // Raised by launchCliPowerShell itself, the reason is the message.
    expect(describeWindowsCliLaunchError(new Error('PowerShell 启动代理未返回有效的终端进程 ID')))
      .toBe('Windows 无法启动 PowerShell：PowerShell 启动代理未返回有效的终端进程 ID')
  })

  it('unwraps a cause PowerShell reported itself in CLIXML, without the position it adds', () => {
    // Constrained Language Mode refuses the [Console] call in the catch, so the host reports.
    const constrained = clixml([
      '无法调用方法。此语言模式仅支持对核心类型调用方法。',
      '所在位置 行:1 字符: 712',
      "+ ... ', '-EncodedCommand', 'JABPAHUAdABwAHUAdAA=') -WorkingDirectory 'D:\\Work' ...",
      '+                                                                ~~~~~~~~~~~~~~~~~~~~~~~~~',
      '    + CategoryInfo          : InvalidOperation: (:) [], RuntimeException',
      '    + FullyQualifiedErrorId : MethodInvocationNotSupportedInConstrainedLanguage',
      ' ',
    ])
    expect(parseWindowsCliLaunchCause(constrained)).toBe('无法调用方法。此语言模式仅支持对核心类型调用方法。')
    const message = describeWindowsCliLaunchError(brokerFailure(constrained))
    expect(message).toBe('Windows 无法启动 PowerShell：无法调用方法。此语言模式仅支持对核心类型调用方法。')
    expect(message).not.toMatch(/CLIXML|<S|_x000D_|CategoryInfo|所在位置/)

    // As Windows PowerShell 5.1 on the CI runner wrote a failed Start-Process: the cause
    // broken over two lines at the console width, then where it happened.
    const wrapped = clixml([
      'Start-Process : Cannot perform operation because the wildcard path ',
      'D:\\作业[1] did not resolve to a file.',
      'At line:1 char:236',
      "+ ... ; try { $process = Start-Process -FilePath 'C:\\Windows\\System32\\Windo ...",
      '+                  ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
      '    + CategoryInfo          : OpenError: (D:\\作业[1]:String) [Start-Process], FileNotFoundException',
      '    + FullyQualifiedErrorId : FileOpenFailure,Microsoft.PowerShell.Commands.StartProcessCommand',
      ' ',
    ])
    expect(describeWindowsCliLaunchError(brokerFailure(wrapped)))
      .toBe('Windows 未能启动 PowerShell，原因已记录到运行日志。')
    expect(parseWindowsCliLaunchCause(wrapped)).toBe('Cannot perform operation because the wildcard path D:\\作业[1] did not resolve to a file.')
  })

  it('unwraps the cause of a script PowerShell never ran, which comes after the quote of it', () => {
    const blocked = 'This script contains malicious content and has been blocked by your antivirus software.'
    // Windows PowerShell 5.1: where, the quote, then the cause, wrapped like the category
    // lines, whose spill-over does not start with "+".
    const fromWindowsPowerShell = clixml([
      'At line:1 char:1',
      '+ try { $OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8E ...',
      '+ ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
      'This script contains malicious content and has been blocked by your antivirus',
      'software.',
      '    + CategoryInfo          : ParserError: (:) [], ParentContainsErrorRecordExce',
      '   ption',
      '    + FullyQualifiedErrorId : ScriptContainedMaliciousContent',
      ' ',
    ])
    expect(parseWindowsCliLaunchCause(fromWindowsPowerShell)).toBe(blocked)
    expect(describeWindowsCliLaunchError(brokerFailure(fromWindowsPowerShell))).toBe('Windows 未能启动 PowerShell，原因已记录到运行日志。')
    // PowerShell 7: the reason alone, "Line |", the quote, then "~" and the cause behind a bar.
    const fromPowerShell7 = clixml([
      '_x001B_[31;1mParserError: ',
      '_x001B_[36;1mLine _x001B_[36;1m|',
      '_x001B_[36;1m   1 | _x001B_[0m try { $OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8E ...',
      '_x001B_[36;1m_x001B_[36;1m     | _x001B_[31;1m ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
      `_x001B_[36;1m_x001B_[36;1m     | _x001B_[31;1m${blocked}_x001B_[0m`,
    ])
    expect(parseWindowsCliLaunchCause(fromPowerShell7)).toBe(blocked)
    expect(describeWindowsCliLaunchError(brokerFailure(fromPowerShell7))).toBe('Windows 未能启动 PowerShell，原因已记录到运行日志。')
  })

  it.each([
    ['plain text', `${unrecognizedCause}\r\n`, unrecognizedCause],
    ['nothing', ' \r\n', null],
    ['CLIXML with escapes', clixml(['a &lt;b&gt; &amp; &quot;c&quot;_x0009_d _x005F_x0041_ D:\\作业[1]']), 'a <b> & "c"\td _x0041_ D:\\作业[1]'],
    ['CLIXML with a line written in two parts', clixmlDocument(
      '<S S="Error">Start-Process : The directory name </S><S S="Error">is invalid._x000D__x000A_</S><S S="Error">At line:1 char:1_x000D__x000A_</S>',
    ), 'The directory name is invalid.'],
    // As PowerShell 7 on the CI runner wrote it: ConciseView on one line, coloured.
    ['CLIXML from PowerShell 7', clixml([
      '_x001B_[31;1mStart-Process: _x001B_[31;1mCannot perform operation because the wildcard path D:\\作业[1] did not resolve to a file._x001B_[0m',
    ]), 'Cannot perform operation because the wildcard path D:\\作业[1] did not resolve to a file.'],
    ['CLIXML with no error in it', clixmlDocument(''), null],
    // The host held its XML while the catch wrote the cause: the header comes first anyway.
    ['the cause between the CLIXML header and the XML', clixmlDocument(progressRecord, `${unrecognizedCause}\r\n`), unrecognizedCause],
    ['the cause before anything in CLIXML', `${unrecognizedCause}\r\n${clixmlDocument(progressRecord)}`, unrecognizedCause],
    ['CLIXML with progress and an error', clixmlDocument(`${progressRecord}<S S="Error">The directory name is invalid._x000D__x000A_</S>`), 'The directory name is invalid.'],
    ['CLIXML cut short', clixmlDocument(progressRecord).slice(0, 120), null],
  ])('reads the cause from stderr holding %s', (_name, stderr, cause) => {
    expect(parseWindowsCliLaunchCause(stderr)).toBe(cause)
  })

  it('keeps what the broker and Node reported for the log, the encoded script left out', () => {
    const constrained = clixml(["+ ... @('-NoLogo', '-EncodedCommand', 'JABPAHUAdABwAHUAdAA=') -WorkingDirectory ..."])
    const output = buildWindowsCliLaunchOutput(brokerFailure(constrained))
    expect(output).toEqual({
      stderr: expect.stringContaining("'-EncodedCommand', '[REDACTED]')"),
      message: expect.stringContaining('-NonInteractive -EncodedCommand [REDACTED]'),
      code: 1,
      signal: null,
      killed: false,
    })
    expect(JSON.stringify(output)).not.toContain('JABPAHUAdABwAHUAdAA')
    expect(buildWindowsCliLaunchOutput(brokerFailure('', { code: null, killed: true, signal: 'SIGTERM' })))
      .toMatchObject({ stderr: null, code: null, signal: 'SIGTERM', killed: true })
    expect(buildWindowsCliLaunchOutput(new Error('PowerShell 启动代理未返回有效的终端进程 ID'))).toEqual({
      stderr: null, message: 'PowerShell 启动代理未返回有效的终端进程 ID', code: null, signal: null, killed: false,
    })
  })

  it.each([
    [{ executable: '', workspace: 'C:\\Work', title: 'Codex' }, 'CLI 路径不能为空'],
    [{ executable: 'codex.cmd', workspace: '  ', title: 'Codex' }, '项目文件夹不能为空'],
    [{ executable: 'codex.cmd', workspace: 'C:\\Work', title: '\0' }, '窗口标题包含无效字符'],
  ])('rejects invalid launch values', (request, message) => {
    expect(() => buildCliLaunchPlan(request, testPowerShell)).toThrow(message)
  })

  it('rejects a bare PowerShell broker path', () => {
    expect(() => buildCliLaunchPlan({
      executable: 'C:\\Tools\\codex.exe',
      workspace: 'C:\\Work',
      title: 'Codex',
    }, 'powershell.exe')).toThrow('系统 PowerShell 路径必须是绝对路径')
  })
})

describe('windows elevation capability', () => {
  it('counts a deny-only administrators group, the way a UAC-filtered admin runs', () => {
    // An administrator running unelevated: the group is there, but deny-only.
    const filteredAdmin = [
      '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
      '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"',
      '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
    ].join('\r\n')
    expect(parseWindowsElevationCapability(filteredAdmin)).toBe('administrator')
    const standard = [
      '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
      '"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group"',
      '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
    ].join('\r\n')
    expect(parseWindowsElevationCapability(standard)).toBe('standard')
  })

  it('asks for the administrators group by SID, not by its localized name, and refuses to guess', () => {
    const localized = [
      '"BUILTIN\\管理员","别名","S-1-5-32-544","仅用于拒绝的组"',
      '"Mandatory Label\\中等强制级别","标签","S-1-16-8192",""',
    ].join('\r\n')
    expect(parseWindowsElevationCapability(localized)).toBe('administrator')
    // A name that merely mentions the SID is not membership.
    expect(parseWindowsElevationCapability('"x S-1-5-32-544","Alias","S-1-5-32-545",""\r\n"L","Label","S-1-16-8192",""'))
      .toBe('standard')
    // Anything that is not whoami's output is no answer.
    expect(parseWindowsElevationCapability('')).toBe('unknown')
    expect(parseWindowsElevationCapability('administrator')).toBe('unknown')
    expect(parseWindowsElevationCapability('"BUILTIN\\Administrators","Alias","S-1-5-32-544",""')).toBe('unknown')
  })

  it.runIf(process.platform === 'win32')('answers the real account without falling back to unknown', async () => {
    await expect(inspectWindowsElevationCapability()).resolves.toMatch(/^(administrator|standard)$/)
    await expect(inspectCurrentWindowsProcessHighIntegrity()).resolves.toEqual(expect.any(Boolean))
  })

  it('tells a cancelled prompt apart from an account that cannot elevate', () => {
    const cancelled = windowsElevationCancelledMessage('Node.js', 'administrator')
    expect(cancelled).toContain('已取消管理员授权')
    expect(cancelled).toContain('重新点击安装')
    expect(cancelled).not.toContain('没有管理员权限')

    const blocked = windowsElevationCancelledMessage('Node.js', 'standard')
    expect(blocked).toContain('已取消管理员授权')
    expect(blocked).toContain(windowsStandardAccountAdvice())
    expect(blocked).not.toContain('重新点击安装')
  })

  it('keeps the old advice when the probe could not answer', () => {
    expect(windowsElevationDeniedMessage('Codex 桌面端')).toContain('点击「是」')
    expect(windowsElevationDeniedMessage('Codex 桌面端', 'standard')).not.toContain('点击「是」')
  })

  // Both elevated installers refuse a token from another account (exit 2225), so a
  // standard user who types an administrator's password still gets nothing. The advice
  // used to say exactly that, which sent people in a circle.
  it('sends a standard account to an administrator account instead of the password prompt', () => {
    expect(windowsStandardAccountAdvice()).toBe('此 Windows 账号没有管理员权限，无法完成安装。请先使用管理员账号登录 Windows，并在星芒中完成 Node.js 的安装，安装后本机所有 Windows 账号均可使用；随后切换回此账号并点击「重试」。公司或学校的电脑请联系 IT 协助。')
    expect(windowsStandardAccountAdvice({ kind: 'account', product: 'Codex 桌面端' })).toBe(
      '此 Windows 账号没有管理员权限，无法安装 Codex 桌面端。如需使用，请使用管理员账号登录 Windows，并在该账号中安装和使用。公司或学校的电脑请联系 IT 协助。',
    )
    for (const advice of [windowsStandardAccountAdvice(), windowsStandardAccountAdvice({ kind: 'account', product: 'Claude Desktop' })]) {
      expect(advice).not.toContain('密码')
      expect(advice).not.toContain('管理员组')
    }
    // 桌面端只注册给装它的那个账号，不能说装一次大家都能用。
    expect(windowsStandardAccountAdvice({ kind: 'account', product: 'Claude Desktop' })).not.toContain('所有 Windows 账号均可使用')
    expect(windowsElevationDeniedMessage('Claude Desktop ', 'standard', { kind: 'account', product: 'Claude Desktop' }))
      .toBe('未获得管理员权限，Claude Desktop 安装已停止。此 Windows 账号没有管理员权限，无法安装 Claude Desktop。如需使用，请使用管理员账号登录 Windows，并在该账号中安装和使用。公司或学校的电脑请联系 IT 协助。')
  })

  // #1321: when the probe cannot tell the account type, the denied sentence used to
  // tell a standard user to type an administrator's password, which ends in 2225 too.
  it('points an unconfirmed standard account at an administrator account, never at the password prompt', () => {
    expect(windowsElevationDeniedMessage('Node.js '))
      .toBe('未获得管理员权限，Node.js 安装已停止。请在弹出的授权窗口中点击「是」；如本机登录的是普通账号，请先使用管理员账号登录 Windows 完成安装，安装后本机所有 Windows 账号均可使用。')
    expect(windowsElevationDeniedMessage('Codex 桌面端', 'unknown', { kind: 'account', product: 'Codex 桌面端' }))
      .toBe('未获得管理员权限，Codex 桌面端安装已停止。请在弹出的授权窗口中点击「是」；如本机登录的是普通账号，请使用管理员账号登录 Windows，并在该账号中安装和使用。')
    for (const capability of ['administrator', 'standard', 'unknown'] as const) {
      for (const target of [{ kind: 'machine' }, { kind: 'account', product: 'Claude Desktop' }] as const) {
        expect(windowsElevationDeniedMessage('Node.js ', capability, target)).not.toContain('密码')
        expect(windowsElevationCancelledMessage('Node.js ', capability, target)).not.toContain('密码')
      }
    }
    // 桌面端只注册给装它的那个账号。
    expect(windowsElevationDeniedMessage('Claude Desktop ', 'unknown', { kind: 'account', product: 'Claude Desktop' }))
      .not.toContain('所有 Windows 账号均可使用')
  })

  it('never proposes running this app elevated as the fix', () => {
    for (const capability of ['administrator', 'standard', 'unknown'] as const) {
      expect(windowsElevationCancelledMessage('Node.js', capability)).not.toContain('以管理员身份运行')
      expect(windowsElevationDeniedMessage('Node.js', capability)).not.toContain('以管理员身份运行')
    }
  })
})

describe('current Windows token groups', () => {
  const whoamiOutput = '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""'
  // Points whoami at a folder that does not exist, so any whoami started with it fails.
  const missingWhoami: WindowsMachinePaths = {
    ...testMachinePaths,
    system32: path.win32.join(os.tmpdir(), `xingmang-no-whoami-${process.pid}`),
  }

  function pendingQuery() {
    let answer: (output: string) => void = () => undefined
    const query = vi.fn((_options: WindowsAdministratorProbeOptions) => new Promise<string>((resolve) => { answer = resolve }))
    return { query, answer: (output: string) => answer(output) }
  }

  it('asks once and hands every later caller the same answer', async () => {
    const query = vi.fn(async (_options: WindowsAdministratorProbeOptions) => whoamiOutput)
    const read = createCurrentWindowsTokenGroupsReader(query)
    // Launch: the execution boundary asks first, the update account probe follows.
    await expect(read({})).resolves.toBe(whoamiOutput)
    await expect(read({ timeoutMs: 3_000 })).resolves.toBe(whoamiOutput)
    await expect(read({ timeoutMs: 3_000, machinePaths: testMachinePaths })).resolves.toBe(whoamiOutput)
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith({})
  })

  it('lets callers that overlap share the query in flight', async () => {
    const { query, answer } = pendingQuery()
    const read = createCurrentWindowsTokenGroupsReader(query)
    const first = read({})
    const second = read({ timeoutMs: 3_000 })
    answer(whoamiOutput)
    await expect(Promise.all([first, second])).resolves.toEqual([whoamiOutput, whoamiOutput])
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('does not keep a failure, so the next caller asks again', async () => {
    const query = vi.fn<(options: WindowsAdministratorProbeOptions) => Promise<string>>()
      .mockRejectedValueOnce(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }))
      .mockResolvedValue(whoamiOutput)
    const read = createCurrentWindowsTokenGroupsReader(query)
    await expect(read({})).rejects.toThrow('Command failed')
    await expect(read({ timeoutMs: 3_000 })).resolves.toBe(whoamiOutput)
    await expect(read({})).resolves.toBe(whoamiOutput)
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('ends only the aborted caller\'s wait and never hands whoami the signal', async () => {
    const { query, answer } = pendingQuery()
    const read = createCurrentWindowsTokenGroupsReader(query)
    const selfCheck = new AbortController()
    const fromSelfCheck = read({ timeoutMs: 3_000, signal: selfCheck.signal })
    const fromInstall = read({})
    selfCheck.abort(new Error('self-check budget spent'))
    await expect(fromSelfCheck).rejects.toThrow('self-check budget spent')
    answer(whoamiOutput)
    await expect(fromInstall).resolves.toBe(whoamiOutput)
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith({ timeoutMs: 3_000 })
  })

  it('starts nothing for a caller that has already given up', async () => {
    const query = vi.fn(async (_options: WindowsAdministratorProbeOptions) => whoamiOutput)
    const read = createCurrentWindowsTokenGroupsReader(query)
    const gaveUp = new AbortController()
    gaveUp.abort(new Error('self-check budget spent'))
    await expect(read({ signal: gaveUp.signal })).rejects.toThrow('self-check budget spent')
    expect(query).not.toHaveBeenCalled()
  })

  it.runIf(process.platform === 'win32')('starts whoami once for every probe in a run', async () => {
    vi.resetModules()
    const fresh = await import('./windows-elevation')
    const rid = await fresh.inspectCurrentWindowsIntegrityRid()
    expect(rid).not.toBeNull()
    // A second whoami pointed here could not start; the answers can only be the first one's.
    await expect(fresh.inspectWindowsElevationCapability({ machinePaths: missingWhoami }))
      .resolves.toMatch(/^(administrator|standard)$/)
    await expect(fresh.inspectCurrentWindowsProcessHighIntegrity({ machinePaths: missingWhoami }))
      .resolves.toBe(rid !== null && rid >= 0x3000)
  })

  it.runIf(process.platform === 'win32')('asks the real whoami again after one that could not start', async () => {
    vi.resetModules()
    const fresh = await import('./windows-elevation')
    await expect(fresh.inspectCurrentWindowsIntegrityRid({ machinePaths: missingWhoami })).rejects.toThrow()
    await expect(fresh.inspectWindowsElevationCapability({ machinePaths: missingWhoami })).resolves.toBe('unknown')
    await expect(fresh.inspectCurrentWindowsIntegrityRid()).resolves.toBeGreaterThanOrEqual(4096)
  })
})

// PowerShell reads U+2018..U+201B as single quotes and U+201C..U+201E as double
// quotes (CharExtensions.IsSingleQuote / IsDoubleQuote in engine/parser/CharTraits.cs).
const powerShellSingleQuotes = ['\'', '\u2018', '\u2019', '\u201a', '\u201b']
const powerShellDoubleQuotes = ['"', '\u201c', '\u201d', '\u201e']
const injectionMarker = 'XINGMANG_TEST_INJECTION'

interface PowerShellQuoteScan {
  /** The script with every string literal replaced by an empty pair of quotes. */
  code: string
  /** Decoded values of the verbatim (single-quoted) literals, in order. */
  literals: string[]
  unterminated: boolean
}

// Follows Tokenizer.ScanStringLiteral / ScanStringExpandable: inside a string a
// quote of the same kind followed by another is one literal copy of the second,
// and a backtick escapes the next character in code and in expandable strings.
// The generated scripts use no comments or here-strings, so neither is modelled.
function scanPowerShellQuotes(script: string): PowerShellQuoteScan {
  const scan: PowerShellQuoteScan = { code: '', literals: [], unterminated: false }
  let index = 0
  while (index < script.length) {
    const char = script[index]
    if (char === '`') {
      scan.code += script.slice(index, index + 2)
      index += 2
      continue
    }
    const quotes = powerShellSingleQuotes.includes(char)
      ? powerShellSingleQuotes
      : powerShellDoubleQuotes.includes(char) ? powerShellDoubleQuotes : null
    if (!quotes) {
      scan.code += char
      index += 1
      continue
    }
    let value = ''
    let closed = false
    index += 1
    while (index < script.length) {
      const next = script[index]
      if (quotes === powerShellDoubleQuotes && next === '`') {
        value += script.slice(index, index + 2)
        index += 2
      } else if (quotes.includes(next) && quotes.includes(script[index + 1] ?? '')) {
        value += script[index + 1]
        index += 2
      } else if (quotes.includes(next)) {
        index += 1
        closed = true
        break
      } else {
        value += next
        index += 1
      }
    }
    if (!closed) scan.unterminated = true
    if (quotes === powerShellSingleQuotes) scan.literals.push(value)
    scan.code += quotes === powerShellSingleQuotes ? "''" : '""'
  }
  return scan
}

/** A legal Windows path that ends its literal early and runs a command if a quote is left unescaped. */
function hostilePath(quote: string, extension: string): string {
  return `C:\\Users\\O${quote}Brien${quote}; Write-Output ${injectionMarker}; ${quote}\\AppData\\Local\\Temp\\x${extension}`
}

function expectQuotedLike(script: string, benignScript: string): PowerShellQuoteScan {
  const scan = scanPowerShellQuotes(script)
  expect(scan.unterminated).toBe(false)
  expect(scan.code).not.toContain(injectionMarker)
  // Only literal contents may differ from the same script built from a harmless path.
  expect(scan.code).toBe(scanPowerShellQuotes(benignScript).code)
  return scan
}

function decodeTerminalScript(brokerScript: string): string {
  const literals = scanPowerShellQuotes(brokerScript).literals
  const encoded = literals[literals.indexOf('-EncodedCommand') + 1]
  expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/)
  return decodeWindowsPowerShellCommand(encoded)
}

describe('PowerShell verbatim literals', () => {
  it.each(powerShellSingleQuotes)('doubles the single quote %j so it stays inside the literal', (quote) => {
    const value = `C:\\Users\\O${quote}Brien`
    const literal = powerShellLiteral(value)
    expect(literal).toBe(`'C:\\Users\\O${quote}${quote}Brien'`)
    expect(scanPowerShellQuotes(`$path = ${literal}`))
      .toEqual({ code: "$path = ''", literals: [value], unterminated: false })
  })

  it('escapes typographic and ASCII quotes mixed in one value, including at both ends', () => {
    const value = '\u2019\'\u2018 it\'s \u201a\u201b\'\' \u2019'
    const literal = powerShellLiteral(value)
    expect(literal).toBe('\'\u2019\u2019\'\'\u2018\u2018 it\'\'s \u201a\u201a\u201b\u201b\'\'\'\' \u2019\u2019\'')
    expect(scanPowerShellQuotes(literal)).toEqual({ code: "''", literals: [value], unterminated: false })
  })

  it('leaves double quotes and backticks alone, since a verbatim literal never expands them', () => {
    expect(powerShellLiteral('\u201c$env:PATH\u201d `n "x"')).toBe('\'\u201c$env:PATH\u201d `n "x"\'')
  })

  it.each(powerShellSingleQuotes)('keeps a hostile path with %j as data in the CLI terminal scripts', (quote) => {
    const workspace = hostilePath(quote, '')
    const request = {
      executable: `${workspace}\\codex.cmd`,
      argv: [`${workspace}\\cli.js`, `--note=${quote}x`],
      workspace,
      title: `Codex CLI ${quote}`,
    }
    const benign = {
      executable: 'C:\\Tools\\codex.cmd',
      argv: ['C:\\Tools\\cli.js', '--note=x'],
      workspace: 'C:\\Work',
      title: 'Codex CLI',
    }
    const broker = decodeWindowsPowerShellCommand(buildCliLaunchPlan(request, testPowerShell).argv.at(-1)!)
    const benignBroker = decodeWindowsPowerShellCommand(buildCliLaunchPlan(benign, testPowerShell).argv.at(-1)!)
    expect(expectQuotedLike(broker, benignBroker).literals).toContain(workspace)
    const terminal = decodeTerminalScript(broker)
    expect(expectQuotedLike(terminal, decodeTerminalScript(benignBroker)).literals)
      .toEqual(expect.arrayContaining([workspace, request.executable, ...request.argv, request.title]))
  })

  it.each(powerShellSingleQuotes)('keeps a hostile MSI path with %j as data in both Node.js UAC scripts', (quote) => {
    function scripts(msiPath: string) {
      const plan = buildNodeRuntimeInstallPlan(msiPath, testPowerShell, false, testMachinePaths, 'a'.repeat(64))
      return {
        broker: buildNodeRuntimeUacBrokerScript(plan.msi, testPowerShell),
        installer: buildNodeRuntimeElevatedInstallScript(plan.msi),
      }
    }
    const msiPath = hostilePath(quote, '.msi')
    const hostile = scripts(msiPath)
    const benign = scripts('C:\\Temp\\node.msi')
    const brokerLiterals = expectQuotedLike(hostile.broker, benign.broker).literals
    expect(brokerLiterals).toContain(msiPath)
    // The elevated script travels inside the broker as one literal and must decode back exactly.
    expect(brokerLiterals).toContain(hostile.installer)
    expect(expectQuotedLike(hostile.installer, benign.installer).literals).toContain(msiPath)
  })

  it.each(powerShellSingleQuotes)('keeps a hostile MSIX path with %j as data in both Codex Desktop UAC scripts', (quote) => {
    const sha256Base64 = Buffer.alloc(32, 1).toString('base64')
    const packagePath = hostilePath(quote, '.msix')
    const benignPath = 'C:\\Temp\\Codex.msix'
    const installer = buildCodexAppxElevationScript(packagePath, sha256Base64)
    const broker = buildCodexAppxUacBrokerScript(testPowerShell, packagePath, sha256Base64)
    const benignBroker = buildCodexAppxUacBrokerScript(testPowerShell, benignPath, sha256Base64)
    expect(expectQuotedLike(broker, benignBroker).literals).toContain(installer)
    expect(expectQuotedLike(installer, buildCodexAppxElevationScript(benignPath, sha256Base64)).literals)
      .toContain(packagePath)
  })

  it.each(powerShellSingleQuotes)('keeps a leftover Claude version path with %j as data in the copyable command', (quote) => {
    const file = hostilePath(quote, '')
    const command = buildClaudeRetainedVersionFilesCommand([file, 'C:\\Other'], 'win32')!
    const benign = buildClaudeRetainedVersionFilesCommand(['C:\\Temp\\2.1.0', 'C:\\Other'], 'win32')!
    expect(expectQuotedLike(command, benign).literals).toEqual([file, 'C:\\Other'])
  })
})

// WildcardPattern.ContainsWildcardCharacters and WildcardPattern.Unescape
// (engine/regex.cs): what the globber does with Start-Process -WorkingDirectory
// before it looks on disk. A value with no wildcard left is unescaped once and
// must then exist exactly as it reads.
const powerShellWildcardCharacters = '*?[]'

function containsPowerShellWildcard(pattern: string): boolean {
  for (let index = 0; index < pattern.length; index += 1) {
    if (powerShellWildcardCharacters.includes(pattern[index])) return true
    if (pattern[index] === '`') index += 1
  }
  return false
}

function unescapePowerShellWildcard(pattern: string): string {
  let result = ''
  let escaping = false
  for (const char of pattern) {
    if (char === '`' && !escaping) {
      escaping = true
      continue
    }
    if (escaping && char !== '`' && !powerShellWildcardCharacters.includes(char)) result += '`'
    result += char
    escaping = false
  }
  return escaping ? `${result}\`` : result
}

describe('PowerShell wildcard escaping', () => {
  it.each([
    ['D:\\作业[1]', 'D:\\作业`[1`]'],
    ['D:\\[2024]课程资料\\作业', 'D:\\`[2024`]课程资料\\作业'],
    ['C:\\a`b', 'C:\\a``b'],
    ['C:\\a`[1]', 'C:\\a```[1`]'],
    ['*?', '`*`?'],
  ])('escapes %j', (value, escaped) => {
    expect(escapePowerShellWildcard(value)).toBe(escaped)
  })

  it.each([
    'C:\\Work & Test\\O\'Brien',
    'D:\\毕业设计【最终版】(1) {x}',
  ])('leaves %j as it is, since nothing in it is a wildcard', (value) => {
    expect(escapePowerShellWildcard(value)).toBe(value)
  })

  it.each([
    'D:\\作业[1]',
    'D:\\作业[12]',
    'D:\\a]b[',
    'C:\\a`b',
    'C:\\a`[1]',
    'C:\\a``[x]``',
    'C:\\trailing`',
    'C:\\x`*`?',
  ])('lets PowerShell read %j back as the same literal folder', (value) => {
    const escaped = escapePowerShellWildcard(value)
    expect(containsPowerShellWildcard(escaped)).toBe(false)
    expect(unescapePowerShellWildcard(escaped)).toBe(value)
  })

  it('reads an unescaped folder as a pattern, which is what kept it from opening', () => {
    expect(containsPowerShellWildcard('D:\\作业[1]')).toBe(true)
    // Escaping only the brackets is not enough once a backtick comes before one.
    expect(containsPowerShellWildcard('C:\\a`[1]'.replace(/[[\]]/g, '`$&'))).toBe(true)
  })
})

// Random inputs (fast-check): folder names heavy on every quote PowerShell
// knows, backticks and wildcard characters, read back with the same scanners
// the examples above use. A failing run prints its seed and the smallest name
// that escaped its literal or turned back into a pattern.
describe('PowerShell quoting with random inputs', () => {
  const awkward = fc.constantFrom(...powerShellSingleQuotes, ...powerShellDoubleQuotes, '`', '$', '[', ']', '*', '?', '(', ')', ';', '&', '|', '#', '@', '{', '}', '\\', ' ', 'a', '作')
  const folderName = fc.oneof(
    fc.string({ unit: awkward, maxLength: 24 }),
    fc.string({ unit: 'binary', maxLength: 24 }),
  )

  it('keeps any text one verbatim literal, with the code after it untouched', () => {
    fc.assert(fc.property(folderName, (value) => {
      expect(scanPowerShellQuotes(`$path = ${powerShellLiteral(value)}; Remove-Item -LiteralPath $path`))
        .toEqual({ code: "$path = ''; Remove-Item -LiteralPath $path", literals: [value], unterminated: false })
    }), { numRuns: 500 })
  })

  it('escapes any folder name so it holds no live wildcard and reads back as itself', () => {
    fc.assert(fc.property(folderName, (value) => {
      const escaped = escapePowerShellWildcard(value)
      expect(containsPowerShellWildcard(escaped)).toBe(false)
      expect(unescapePowerShellWildcard(escaped)).toBe(value)
      expect(scanPowerShellQuotes(powerShellLiteral(escaped)).literals).toEqual([escaped])
    }), { numRuns: 500 })
  })
})

describe('unelevated uninstall command window', () => {
  const text = {
    title: '星芒：卸载 Claude Code',
    running: '正在卸载 Claude Code，请稍候，请勿关闭此窗口。',
    succeeded: '卸载完成。现在可以关闭此窗口，返回星芒点击「重新检测」。',
    failed: '卸载未完成（错误代码 {code}）。请关闭此窗口，返回星芒点击「重新检测」；如仍未卸载，请联系客服。',
  }
  const chcp = 'C:\\Windows\\System32\\chcp.com'
  const npmTarget = {
    prefix: 'C:\\用户\\工具 目录',
    packageName: '@anthropic-ai/claude-code',
    packageRoot: 'C:\\用户\\工具 目录\\node_modules\\@anthropic-ai\\claude-code',
  }

  it('switches the window to UTF-8 before any Chinese line is read', () => {
    // 已知33：窗口里的字说中文。cmd 一行一行按当时的代码页读，头两行必须只有 ASCII。
    const script = buildUnelevatedCommandScript(npmTarget, text, chcp)
    const lines = script.split('\r\n')
    expect(lines.slice(0, 2)).toEqual(['@echo off', '"C:\\Windows\\System32\\chcp.com" 65001 >nul'])
    expect(lines.slice(0, 2).every((line) => /^[\x20-\x7E]*$/.test(line))).toBe(true)
    expect(lines).toEqual([
      '@echo off',
      '"C:\\Windows\\System32\\chcp.com" 65001 >nul',
      'title 星芒：卸载 Claude Code',
      'echo 正在卸载 Claude Code，请稍候，请勿关闭此窗口。',
      'echo.',
      'setlocal DisableDelayedExpansion',
      'set "errorlevel="',
      expect.stringMatching(/^"C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/),
      'set "exitCode=%errorlevel%"',
      'echo.',
      'if not "%exitCode%"=="0" (echo 卸载未完成（错误代码 %exitCode%）。请关闭此窗口，返回星芒点击「重新检测」；如仍未卸载，请联系客服。) else (echo 卸载完成。现在可以关闭此窗口，返回星芒点击「重新检测」。)',
      'echo.',
      'pause',
      'del "%~f0"',
      '',
    ])
    expect(script).not.toMatch(/Running:|Completed successfully|FAILED with code|refresh the app/)
    expect(script).not.toContain(npmTarget.prefix)
    expect(lines.every((line) => line.length < 8191)).toBe(true)
  })

  it('builds a constrained-language probe that requires a single medium RID and verifies the selected directory', () => {
    const prefix = "D:\\中文 [1]\\O’Brien's tool"
    const target = { ...npmTarget, prefix, packageRoot: path.win32.join(prefix, 'node_modules', npmTarget.packageName) }
    const script = buildUnelevatedCommandScript(target, text, chcp)
    expect(script).not.toContain(prefix)
    const program = decodeWindowsPowerShellCommand(script.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)![1])
    expect(program.trimStart()).toMatch(/^Import-Module -Name \(\$PSHOME \+ '\\Modules\\Microsoft\.PowerShell\.Utility\\/i)
    expect(program).toContain("Import-Module -Name ($PSHOME + '\\Modules\\Microsoft.PowerShell.Management\\")
    expect(program).not.toMatch(/Test-Path|::|\[pscustomobject\]|Add-Type|Invoke-Expression/i)
    expect(program).toContain("& 'C:\\Windows\\System32\\whoami.exe' /groups /fo csv /nh")
    expect(program).toContain('$labels.Count -ne 1')
    expect(program).toContain('"S-1-16-8192"')
    expect(program).toContain("$prefix = 'D:\\中文 [1]\\O’’Brien''s tool'")
    expect(program).toContain("$name = '@anthropic-ai/claude-code'")
    expect(program).toContain('Get-Item -LiteralPath $current -Force -ErrorAction Stop')
    expect(program).toContain('PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand')
    expect(program).toContain('Get-ChildItem -LiteralPath $parent -Force -Name -ErrorAction Stop')
    expect(program).toContain('-band 1024')
    const run = '& $node $npm uninstall --global "--prefix=$prefix" --ignore-scripts --no-audit --no-fund $name'
    expect(program).toContain(run)
    const [before, after] = program.split(run)
    expect(before).toContain('if (!(Test-PackageRoot)) { exit 1 }')
    expect(after).toContain('if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }')
    expect(after).toMatch(/if \(Test-PackageRoot\) \{ exit 1 \}\s+exit 0/)
  })

  it('refuses a command line or a sentence that could become another command', () => {
    for (const packageName of ['包', '@openai/codex', '@else/unknown', 'npm & more', '--help']) {
      expect(() => buildUnelevatedCommandScript({ ...npmTarget, packageName }, text, chcp)).toThrow('卸载目标')
    }
    for (const unsafe of ['卸载 & calc', '卸载 | more', '卸载 > out', '卸载 ^', '卸载 %PATH%', '卸载 "x"', '卸载 (x)', '卸载\r\ncalc'])
      expect(() => buildUnelevatedCommandScript(npmTarget, { ...text, running: unsafe }, chcp)).toThrow('命令符号')
    expect(() => buildUnelevatedCommandScript(npmTarget, { ...text, title: ' ' }, chcp)).toThrow('命令符号')
    expect(() => buildUnelevatedCommandScript(npmTarget, text, 'chcp.com')).toThrow('chcp 路径')
    expect(() => buildUnelevatedCommandScript(npmTarget, text, 'C:\\系统\\chcp.com')).toThrow('chcp 路径')
  })

  it('rejects redirected, relative, ambiguous or inconsistent package paths before writing a script', () => {
    for (const prefix of ['C:\\', 'D:relative', '..\\npm', '\\\\share\\npm', '\\\\?\\C:\\npm',
      'C:\\user\\..\\npm', 'C:\\user.\\npm', 'C:\\npm:stream', 'C:\\nul\\npm', 'C:\\%APPDATA%\\npm', 'C:\\npm" & other']) {
      const packageRoot = path.win32.join(prefix, 'node_modules', npmTarget.packageName)
      expect(() => buildUnelevatedCommandScript({ ...npmTarget, prefix, packageRoot }, text, chcp)).toThrow('卸载目标')
    }
    fc.assert(fc.property(fc.string(), (extra) => {
      const packageRoot = npmTarget.packageRoot + '\\' + extra
      expect(() => buildUnelevatedCommandScript({ ...npmTarget, packageRoot }, text, chcp)).toThrow('卸载目标')
    }))
  })

  // Why this is safe across the elevation boundary (AGENTS.md I1, I2/T4, I8, I14):
  // 1. High-integrity write confinement (I8): `launchUnelevatedCommandWindow` executes inside the
  //    elevated main process while writing `xingmang-uninstall-<uuid>.cmd` into `os.tmpdir()` (`%TEMP%`),
  //    which medium-integrity processes control. `{ flag: 'wx' }` (`CREATE_NEW`) only refuses a final
  //    leaf symlink; the Windows kernel still traverses any NTFS directory junction (`mklink /J`, which
  //    requires no admin or symlink privilege) on parent components with the caller's Administrator
  //    token, allowing a medium-integrity process to redirect the write into All Users Startup or
  //    another privileged system directory. Walking every path component with both
  //    `assertNoReparseComponents` and `findReparseComponent` before and after `writeFile` — and
  //    again before error-path `unlink` — guarantees no symlink or junction is traversed across the
  //    integrity boundary, even if a same-user relocated-folder policy were ever left active.
  // 2. High-integrity broker spawn hygiene (I1, I2/T4, I14): Although `explorer.exe` forwards shell
  //    activation to the interactive desktop shell running under the logged-on user's token, the
  //    initial `explorer.exe` stub child starts with the parent's Administrator token (and stays
  //    alive if no shell is running). Resolving `explorer.exe` strictly from `machinePaths.systemRoot`
  //    with canonical `realpath` verification, pinning `cwd` to `machinePaths.systemRoot`, passing
  //    `shell: false` with an argv array, and filtering `request.env ?? process.env` through
  //    `trustedCommandEnvironment` prevents untrusted `PATH` entries, loader/profiler hooks
  //    (`COR_*`, `CORECLR_*`, `DOTNET_STARTUP_HOOKS`, `NODE_OPTIONS`, `ELECTRON_*`, `PSModulePath`),
  //    or spoofed `SystemRoot`/`COMSPEC` from crossing into the elevated child creation path.
  describe('launchUnelevatedCommandWindow elevation boundary', () => {
    const tempRoots: string[] = []

    function createTempRoot(): string {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-unelevated-win-'))
      tempRoots.push(directory)
      return directory
    }

    function fakeSpawnRecorder() {
      const calls: Array<{
        command: string
        args: readonly string[]
        options: Record<string, unknown>
        child: EventEmitter & { unref: ReturnType<typeof vi.fn> }
      }> = []
      const spawnProcess = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
        calls.push({ command, args, options, child })
        return child as unknown as ChildProcess
      }) as unknown as typeof import('node:child_process').spawn
      return { calls, spawnProcess }
    }

    afterEach(() => {
      setRelocatedFolderPolicy(null)
      for (const root of tempRoots.splice(0)) {
        fs.rmSync(root, { recursive: true, force: true })
      }
    })

    it('sanitizes both inherited and caller-supplied environments through trustedCommandEnvironment before spawning Explorer', async () => {
      const poisonedEnv: NodeJS.ProcessEnv = {
        PATH: ['D:\\Users\\attacker\\bin', testMachinePaths.system32].join(path.win32.delimiter),
        NODE_OPTIONS: '--require=D:\\Users\\attacker\\preload.js',
        COR_ENABLE_PROFILING: '1',
        CORECLR_PROFILER: '{11111111-1111-1111-1111-111111111111}',
        DOTNET_STARTUP_HOOKS: 'D:\\Users\\attacker\\Hook.dll',
        ELECTRON_RUN_AS_NODE: '1',
        npm_config_prefix: 'D:\\Users\\attacker\\npm',
        BROWSER: 'D:\\Users\\attacker\\evil.exe',
        COMSPEC: 'D:\\Users\\attacker\\cmd.exe',
        SystemRoot: 'D:\\Users\\attacker\\Windows',
        SAFE_MARKER: 'preserved',
      }

      for (const mode of ['inherited', 'explicit'] as const) {
        const tempDir = createTempRoot()
        const { calls, spawnProcess } = fakeSpawnRecorder()
        await launchUnelevatedCommandWindow(
          {
            npmTarget,
            text,
            machinePaths: testMachinePaths,
            ...(mode === 'explicit' ? { env: poisonedEnv } : {}),
          },
          {
            platform: 'win32',
            baseEnv: poisonedEnv,
            tempDirectory: () => tempDir,
            isExplorerFile: (candidate) => candidate === 'D:\\Windows\\explorer.exe',
            spawnProcess,
          },
        )

        expect(calls).toHaveLength(1)
        const call = calls[0]!
        expect(call.command).toBe('D:\\Windows\\explorer.exe')
        expect(call.args).toHaveLength(1)
        expect(call.args[0]).toMatch(/xingmang-uninstall-[0-9a-f-]{36}\.cmd$/)
        expect(fs.existsSync(call.args[0]!)).toBe(true)
        expect(call.options).toMatchObject({
          cwd: 'D:\\Windows',
          detached: true,
          shell: false,
          stdio: 'ignore',
          windowsHide: false,
        })
        const spawnedEnv = call.options.env as NodeJS.ProcessEnv
        expect(spawnedEnv.SAFE_MARKER).toBe('preserved')
        expect(spawnedEnv.NODE_OPTIONS).toBeUndefined()
        expect(spawnedEnv.COR_ENABLE_PROFILING).toBeUndefined()
        expect(spawnedEnv.CORECLR_PROFILER).toBeUndefined()
        expect(spawnedEnv.DOTNET_STARTUP_HOOKS).toBeUndefined()
        expect(spawnedEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
        expect(spawnedEnv.npm_config_prefix).toBeUndefined()
        expect(spawnedEnv.BROWSER).toBeUndefined()
        expect(spawnedEnv.COMSPEC).toBeUndefined()
        expect(spawnedEnv.SystemRoot).toBe('D:\\Windows')
        expect(spawnedEnv.WINDIR).toBe('D:\\Windows')
        expect(spawnedEnv.PATH).toContain('D:\\Windows\\System32')
        expect(spawnedEnv.PATH).not.toContain('attacker')
        expect(call.child.unref).toHaveBeenCalledTimes(1)
      }
    })

    it('refuses to write through an NTFS directory junction in temp even if a relocated-folder policy is set', async () => {
      const root = createTempRoot()
      const privilegedTarget = path.join(root, 'startup-target')
      const plantedTemp = path.join(root, 'user-temp-junction')
      fs.mkdirSync(privilegedTarget)
      fs.symlinkSync(privilegedTarget, plantedTemp, 'junction')
      setRelocatedFolderPolicy({
        homeDirectories: [root],
        acceptsTarget: () => true,
      })
      const { calls, spawnProcess } = fakeSpawnRecorder()

      await expect(launchUnelevatedCommandWindow(
        {
          npmTarget,
          text,
          machinePaths: testMachinePaths,
        },
        {
          platform: 'win32',
          tempDirectory: () => plantedTemp,
          isExplorerFile: () => true,
          spawnProcess,
        },
      )).rejects.toThrow('符号链接或目录联接')

      expect(fs.readdirSync(privilegedTarget)).toEqual([])
      expect(calls).toEqual([])
    })

    it.runIf(canCreateSymbolicLink)('refuses to write through a directory symbolic link in the temporary path', async () => {
      const root = createTempRoot()
      const target = path.join(root, 'redirected-target')
      const link = path.join(root, 'temp-symlink')
      fs.mkdirSync(target)
      fs.symlinkSync(target, link, 'dir')
      const { calls, spawnProcess } = fakeSpawnRecorder()

      await expect(launchUnelevatedCommandWindow(
        {
          npmTarget,
          text,
          machinePaths: testMachinePaths,
        },
        {
          platform: 'win32',
          tempDirectory: () => link,
          isExplorerFile: () => true,
          spawnProcess,
        },
      )).rejects.toThrow('符号链接或目录联接')

      expect(fs.readdirSync(target)).toEqual([])
      expect(calls).toEqual([])
    })

    it('rejects a redirected Explorer executable and refuses error-path deletion across a late junction swap', async () => {
      const tempParent = createTempRoot()
      const realTemp = path.join(tempParent, 'temp')
      const decoyTarget = path.join(tempParent, 'decoy')
      fs.mkdirSync(realTemp)
      fs.mkdirSync(decoyTarget)
      const { calls, spawnProcess } = fakeSpawnRecorder()

      await expect(launchUnelevatedCommandWindow(
        {
          npmTarget,
          text,
          machinePaths: testMachinePaths,
        },
        {
          platform: 'win32',
          tempDirectory: () => realTemp,
          isExplorerFile: () => true,
          realPath: () => 'D:\\Users\\attacker\\explorer.exe',
          spawnProcess,
        },
      )).rejects.toThrow('符号链接或目录联接')
      expect(calls).toEqual([])

      await launchUnelevatedCommandWindow(
        {
          npmTarget,
          text,
          machinePaths: testMachinePaths,
        },
        {
          platform: 'win32',
          tempDirectory: () => realTemp,
          isExplorerFile: () => true,
          spawnProcess,
        },
      )
      expect(calls).toHaveLength(1)
      const scriptFileName = path.basename(calls[0]!.args[0]!)
      const decoyFile = path.join(decoyTarget, scriptFileName)
      fs.writeFileSync(decoyFile, 'keep')
      fs.rmSync(realTemp, { recursive: true, force: true })
      fs.symlinkSync(decoyTarget, realTemp, 'junction')

      calls[0]!.child.emit('error', new Error('spawn failed'))
      for (let step = 0; step < 10; step += 1) await Promise.resolve()
      expect(fs.readFileSync(decoyFile, 'utf8')).toBe('keep')
    })
  })
})
