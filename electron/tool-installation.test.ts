import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { disposeStagedDarwinCliRecords } from './darwin-cli-staging'
import { DarwinCliProvenanceError } from './macos-code-signing'
import type { DarwinCodexStandaloneSelection } from './macos-codex'
import {
  canVerifyRemainingCli,
  classifyCliInstallDisplaySource,
  cliLaunchArgv,
  createNpmGlobalRootLookup,
  cliResumeLastArgv,
  isCliSessionUuid,
  codexSupportsNoDaemon,
  cliUninstallCapability,
  nativeInstallBinDirectories,
  resolveCliCommand,
  resolveCliInstallation,
  resolveNpmGlobalRoot,
  runDarwinNativeVerificationCommand,
  UnrecognizedDarwinCliError,
  verifiedPackageRoot,
} from './tool-installation'

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-tool-installation-'))
  temporaryDirectories.push(directory)
  return directory
}

function write(filePath: string, content = ''): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o700)
  return filePath
}

function npmPackage(prefix: string, packageName: string, command: string): string {
  const packageRoot = path.join(prefix, 'node_modules', ...packageName.split('/'))
  write(path.join(packageRoot, 'package.json'), JSON.stringify({
    name: packageName,
    version: '1.2.3',
    bin: { [command]: `bin/${command}.js` },
  }))
  write(path.join(packageRoot, 'bin', `${command}.js`), '#!/usr/bin/env node\n')
  return packageRoot
}

function codexStandaloneFixture(options: { quotedPaths?: boolean; absoluteCodexHome?: boolean } = {}) {
  const root = temporaryDirectory()
  const home = path.join(root, options.quotedPaths ? "User's Home Folder" : 'home')
  const codexHome = options.absoluteCodexHome
    ? path.join(root, options.quotedPaths ? "Configured Codex Home's Folder" : 'configured-codex-home')
    : path.join(home, '.codex')
  const target = process.arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin'
  const version = '0.146.0'
  const standaloneRoot = path.join(codexHome, 'packages', 'standalone')
  const releaseRoot = path.join(standaloneRoot, 'releases', `${version}-${target}`)
  const executablePath = write(path.join(releaseRoot, 'bin', 'codex'), '#!/bin/sh\n')
  write(path.join(releaseRoot, 'bin', 'codex-code-mode-host'), 'verified release host\n')
  write(path.join(releaseRoot, 'codex-package.json'), JSON.stringify({
    layoutVersion: 1,
    version,
    target,
    variant: 'codex',
    entrypoint: 'bin/codex',
  }))
  const currentLink = path.join(standaloneRoot, 'current')
  fs.mkdirSync(path.dirname(currentLink), { recursive: true })
  fs.symlinkSync(path.join('releases', `${version}-${target}`), currentLink)

  const visibleCommand = path.join(home, '.local', 'bin', 'codex')
  const hostLink = path.join(home, '.local', 'bin', 'codex-code-mode-host')
  fs.mkdirSync(path.dirname(visibleCommand), { recursive: true })
  fs.symlinkSync(path.join(currentLink, 'bin', 'codex'), visibleCommand)
  const userOwnedHost = write(path.join(root, 'user-files', 'codex-code-mode-host'), 'user-owned host\n')
  fs.symlinkSync(userOwnedHost, hostLink)

  const unrelatedTarget = write(path.join(root, 'user-files', 'unrelated-helper'), 'user-owned helper\n')
  const unrelatedLink = path.join(home, '.local', 'bin', 'codex-user-helper')
  fs.symlinkSync(unrelatedTarget, unrelatedLink)
  fs.mkdirSync(path.join(home, '.Trash'), { recursive: true })

  return {
    codexHome,
    currentLink,
    executablePath,
    home,
    hostLink,
    releaseRoot,
    standaloneRoot,
    target,
    unrelatedLink,
    version,
    visibleCommand,
  }
}

function officialCodexResult(
  fixture: ReturnType<typeof codexStandaloneFixture>,
  spec: { executable: string; argv: readonly string[] },
): { stdout: string; stderr: string } {
  if (spec.executable === '/usr/bin/codesign' && spec.argv[0] === '-dv') {
    return {
      stdout: '',
      stderr: [
        'Authority=Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)',
        'TeamIdentifier=2DC432GLL2',
      ].join('\n'),
    }
  }
  if (spec.argv[0] === '--version') {
    return { stdout: `codex-cli ${fixture.version}\n`, stderr: '' }
  }
  return { stdout: '', stderr: '' }
}

async function verifiedStandalone(
  fixture: ReturnType<typeof codexStandaloneFixture>,
): Promise<{
  installation: NonNullable<Awaited<ReturnType<typeof resolveCliInstallation>>>
  selection: DarwinCodexStandaloneSelection
}> {
  const env = {
    HOME: fixture.home,
    PATH: path.dirname(fixture.visibleCommand),
    ...(fixture.codexHome !== path.join(fixture.home, '.codex')
      ? { CODEX_HOME: fixture.codexHome }
      : {}),
  }
  const installation = await resolveCliInstallation('codex', {
    env,
    executablePath: fixture.visibleCommand,
    npmGlobalRoot: path.join(fixture.home, 'missing-node-modules'),
    platform: 'darwin',
  })
  if (!installation) throw new Error('fixture installation was not resolved')
  const command = await resolveCliCommand('codex', env, 'trusted-only', {
    arch: process.arch,
    platform: 'darwin',
    runCommand: async (spec) => officialCodexResult(fixture, spec),
  })
  if (!command.verifiedDarwinStandalone) throw new Error('fixture was not verified')
  return { installation, selection: command.verifiedDarwinStandalone }
}

function linkedFileSnapshot(filePath: string) {
  const target = fs.readlinkSync(filePath)
  const content = fs.readFileSync(filePath, 'utf8')
  const stats = fs.lstatSync(filePath, { bigint: true })
  return {
    target,
    content,
    identity: {
      dev: stats.dev,
      ino: stats.ino,
      mode: stats.mode,
      size: stats.size,
      ctimeNs: stats.ctimeNs,
      mtimeNs: stats.mtimeNs,
    },
  }
}

afterEach(async () => {
  await disposeStagedDarwinCliRecords()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('CLI installation resolution', () => {
  it('rechecks a Windows CLI from a full scan even when only the status survived the uninstall window', async () => {
    const prefix = temporaryDirectory()
    const command = write(path.join(prefix, 'codex.cmd'), '@node "%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n')
    const directory = npmPackage(prefix, '@openai/codex', 'codex')
    const status = {
      installed: true, installSource: 'npm' as const, path: command, installDirectory: directory, version: '1.2.3',
    }
    await expect(canVerifyRemainingCli('codex', status, 'win32')).resolves.toBe(true)
    await expect(canVerifyRemainingCli('codex', { ...status, version: '1.2.4' }, 'win32')).resolves.toBe(false)
    await expect(canVerifyRemainingCli('codex', { ...status, path: null }, 'win32')).resolves.toBe(false)
    await expect(canVerifyRemainingCli('codex', { ...status, detectionFailed: true }, 'win32')).resolves.toBe(false)
    await expect(canVerifyRemainingCli('codex', {
      ...status, installSource: 'path', installDirectory: prefix, version: null,
    }, 'win32')).resolves.toBe(false)
    fs.unlinkSync(path.join(directory, 'bin', 'codex.js'))
    await expect(canVerifyRemainingCli('codex', status, 'win32')).resolves.toBe(false)
  })

  it('only enables automatic npm uninstall for the managed prefix', () => {
    const installation = {
      commandPath: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd',
      installDirectory: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex',
      packageRoot: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex',
      npmPrefix: 'C:\\Users\\tester\\AppData\\Roaming\\npm',
      source: 'npm' as const,
    }
    // 提权运行时用户级安装仍可卸载，但必须委派给以登录用户身份运行的窗口，
    // 否则包自带的卸载脚本会拿到管理员令牌。
    expect(cliUninstallCapability('codex', installation, {
      managedNpmPrefix: 'C:\\ProgramData\\XingMangAI\\Cli\\npm',
      platform: 'win32',
    })).toEqual({
      available: true,
      delegated: true,
      reason: '当前为用户级或非托管 npm 安装，将以普通用户权限打开窗口执行卸载',
      manualCommand: "npm.cmd uninstall -g '--prefix=C:\\Users\\tester\\AppData\\Roaming\\npm' --ignore-scripts --no-audit --no-fund @openai/codex",
    })

    expect(cliUninstallCapability('codex', {
      ...installation,
      commandPath: 'C:\\ProgramData\\XingMangAI\\Cli\\npm\\codex.cmd',
      installDirectory: 'C:\\ProgramData\\XingMangAI\\Cli\\npm\\node_modules\\@openai\\codex',
      packageRoot: 'C:\\ProgramData\\XingMangAI\\Cli\\npm\\node_modules\\@openai\\codex',
      npmPrefix: 'C:\\ProgramData\\XingMangAI\\Cli\\npm',
    }, {
      managedNpmPrefix: 'c:\\programdata\\xingmangai\\cli\\npm\\',
      platform: 'win32',
    })).toEqual({ available: true, reason: null, manualCommand: null })
  })

  it('keeps plain npm outside Windows, where there is no npm.ps1 to trip over', () => {
    const installation = {
      commandPath: '/Users/tester/.npm-global/bin/codex',
      installDirectory: '/Users/tester/.npm-global/lib/node_modules/@openai/codex',
      packageRoot: '/Users/tester/.npm-global/lib/node_modules/@openai/codex',
      npmPrefix: '/Users/tester/.npm-global',
      source: 'npm' as const,
    }
    expect(cliUninstallCapability('codex', installation, {
      managedNpmPrefix: '/Users/tester/Library/Application Support/XingMang/npm',
      platform: 'darwin',
    }).manualCommand).toBe("npm uninstall -g '--prefix=/Users/tester/.npm-global' --ignore-scripts --no-audit --no-fund @openai/codex")
  })

  it('limits even the PowerShell fallback to the selected prefix and refuses ambiguous npm targets', () => {
    const prefix = "D:\\用户\\O’Brien\\工具 目录"
    const packageRoot = path.win32.join(prefix, 'node_modules', '@openai', 'codex')
    const installation = {
      commandPath: path.win32.join(prefix, 'codex.cmd'),
      installDirectory: packageRoot, packageRoot, npmPrefix: prefix, source: 'npm' as const,
    }
    const options = { platform: 'win32' as const, windowsExecutionMode: 'trusted-only' as const }
    expect(cliUninstallCapability('codex', installation, options)).toMatchObject({
      available: true, delegated: true,
      manualCommand: "npm.cmd uninstall -g '--prefix=D:\\用户\\O’’Brien\\工具 目录' --ignore-scripts --no-audit --no-fund @openai/codex",
    })
    for (const changed of [
      { npmPrefix: 'C:\\other' }, { npmPrefix: null }, { packageRoot: null },
      { packageRoot: path.win32.join(prefix, 'node_modules', '@anthropic-ai', 'claude-code') },
    ]) {
      expect(cliUninstallCapability('codex', { ...installation, ...changed }, options))
        .toMatchObject({ available: false, manualCommand: null })
    }
  })

  it('allows uninstalling a user-level npm install when the app is not elevated', () => {
    const installation = {
      commandPath: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd',
      installDirectory: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex',
      packageRoot: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex',
      npmPrefix: 'C:\\Users\\tester\\AppData\\Roaming\\npm',
      source: 'npm' as const,
    }
    expect(cliUninstallCapability('codex', installation, {
      managedNpmPrefix: 'C:\\ProgramData\\XingMangAI\\Cli\\npm',
      platform: 'win32',
      windowsExecutionMode: 'same-user',
    })).toEqual({ available: true, reason: null, manualCommand: null, delegated: false })

    // 未提权时直接执行即可，不需要委派——委派只为了甩掉管理员令牌。
    const elevated = cliUninstallCapability('codex', installation, {
      managedNpmPrefix: 'C:\\ProgramData\\XingMangAI\\Cli\\npm',
      platform: 'win32',
      windowsExecutionMode: 'trusted-only',
    })
    expect(elevated.available).toBe(true)
    expect(elevated.delegated).toBe(true)
  })

  it('keeps standard and app-managed native Grok directories uninstallable', () => {
    const installation = {
      commandPath: 'C:\\Users\\tester\\.grok\\bin\\grok.exe',
      installDirectory: 'C:\\Users\\tester\\.grok\\bin',
      packageRoot: null,
      npmPrefix: null,
      source: 'native' as const,
    }
    expect(cliUninstallCapability('grok', installation, {
      homeDirectory: 'C:\\Users\\tester',
      managedNativeDirectory: 'C:\\ProgramData\\XingMangAI\\Cli\\native\\grok',
      platform: 'win32',
    }).available).toBe(true)
    expect(cliUninstallCapability('grok', {
      ...installation,
      commandPath: 'C:\\ProgramData\\XingMangAI\\Cli\\native\\grok\\grok.exe',
      installDirectory: 'C:\\ProgramData\\XingMangAI\\Cli\\native\\grok',
    }, {
      homeDirectory: 'C:\\Users\\tester',
      managedNativeDirectory: 'c:\\programdata\\xingmangai\\cli\\native\\grok\\',
      platform: 'win32',
    }).available).toBe(true)
    expect(cliUninstallCapability('grok', {
      ...installation,
      installDirectory: 'D:\\portable\\grok',
    }, {
      homeDirectory: 'C:\\Users\\tester',
      platform: 'win32',
    })).toMatchObject({ available: false, manualCommand: null })
  })

  it.runIf(process.platform === 'darwin')('carries the fully verified standalone selection through native Codex command resolution', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)

    expect(installation).toMatchObject({
      commandPath: fixture.visibleCommand,
      installDirectory: fs.realpathSync(path.dirname(fixture.visibleCommand)),
      source: 'native',
    })
    expect(selection).toMatchObject({
      requestedExecutablePath: fixture.visibleCommand,
      codexHome: fs.realpathSync(fixture.codexHome),
      releaseRoot: fs.realpathSync(fixture.releaseRoot),
      executablePath: fs.realpathSync(fixture.executablePath),
      target: fixture.target,
      version: fixture.version,
    })
    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: selection,
    }).manualCommand).toEqual(expect.any(String))
  })

  it.runIf(process.platform === 'darwin')('verifies the official canonical Grok selection before returning a native extension command', async () => {
    const home = temporaryDirectory()
    const bin = path.join(home, '.grok', 'bin')
    const executable = write(path.join(bin, 'grok-0.2.118'), '#!/bin/sh\n')
    const canonicalLink = path.join(bin, 'grok')
    fs.symlinkSync(path.basename(executable), canonicalLink)
    const specs: Array<{ executable: string; argv: readonly string[] }> = []

    const command = await resolveCliCommand('grok', {
      HOME: home,
      PATH: bin,
    }, 'trusted-only', {
      platform: 'darwin',
      runCommand: async (spec) => {
        specs.push(spec)
        if (spec.executable === '/usr/bin/codesign' && spec.argv[0] === '-dv') {
          return {
            stdout: '',
            stderr: [
              'Authority=Developer ID Application: X.AI Corporation (5Y6N3AJ54S)',
              'TeamIdentifier=5Y6N3AJ54S',
            ].join('\n'),
          }
        }
        if (spec.argv[0] === '--version') return { stdout: 'grok 0.2.118\n', stderr: '' }
        return { stdout: '', stderr: '' }
      },
    })

    expect(command.executable).not.toBe(fs.realpathSync(executable))
    expect(specs).toEqual([
      {
        executable: '/usr/bin/codesign',
        argv: [
          '--verify',
          '--strict',
          '-R=anchor apple generic'
            + ' and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
            + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
            + ' and certificate leaf[subject.OU] = "5Y6N3AJ54S"',
          command.executable,
        ],
      },
      { executable: command.executable, argv: ['--version'] },
    ])
  })

  it.runIf(process.platform === 'darwin')('fails closed when the canonical Grok signature cannot be verified', async () => {
    const home = temporaryDirectory()
    const bin = path.join(home, '.grok', 'bin')
    const executable = write(path.join(bin, 'grok-0.2.118'), '#!/bin/sh\n')
    fs.symlinkSync(path.basename(executable), path.join(bin, 'grok'))

    const command = resolveCliCommand('grok', {
      HOME: home,
      PATH: bin,
    }, 'trusted-only', {
      platform: 'darwin',
      runCommand: async () => {
        throw new Error('invalid signature')
      },
    })
    // Mac 验收 R1：签名没过的那一份和认不出的布局说同一句客户看得懂的话，
    // 原先点名 Developer ID 的那一层原样留在 cause 里，排查时还看得到。
    const error = await command.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(UnrecognizedDarwinCliError)
    expect((error as Error).message).toContain('使用星芒安装')
    expect((error as Error).cause).toBeInstanceOf(DarwinCliProvenanceError)
    expect(((error as Error).cause as Error).message).toContain('Developer ID')
  })

  it.runIf(process.platform === 'darwin')('reports an OpenAI signature failure on the standalone Codex as an unrecognized copy', async () => {
    const fixture = codexStandaloneFixture()
    const env = { HOME: fixture.home, PATH: path.dirname(fixture.visibleCommand) }

    const error = await resolveCliCommand('codex', env, 'trusted-only', {
      arch: process.arch,
      platform: 'darwin',
      runCommand: async (spec) => {
        if (spec.executable === '/usr/bin/codesign') throw new Error('invalid signature')
        return officialCodexResult(fixture, spec)
      },
    }).catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(UnrecognizedDarwinCliError)
    expect(((error as Error).cause as Error).message).toContain('OpenAI Developer ID')
  })

  it.runIf(process.platform === 'darwin')('reports a standalone Codex whose version disagrees with its manifest as an unrecognized copy', async () => {
    const fixture = codexStandaloneFixture()
    const env = { HOME: fixture.home, PATH: path.dirname(fixture.visibleCommand) }

    const error = await resolveCliCommand('codex', env, 'trusted-only', {
      arch: process.arch,
      platform: 'darwin',
      runCommand: async (spec) => (spec.argv[0] === '--version'
        ? { stdout: 'codex-cli 9.9.9\n', stderr: '' }
        : officialCodexResult(fixture, spec)),
    }).catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(UnrecognizedDarwinCliError)
  })

  it.runIf(process.platform === 'darwin')('keeps a version command that cannot start as its own error instead of calling the copy unrecognized', async () => {
    const fixture = codexStandaloneFixture()
    const env = { HOME: fixture.home, PATH: path.dirname(fixture.visibleCommand) }

    const error = await resolveCliCommand('codex', env, 'trusted-only', {
      arch: process.arch,
      platform: 'darwin',
      runCommand: async (spec) => {
        if (spec.argv[0] === '--version') throw new Error('spawn EAGAIN')
        return officialCodexResult(fixture, spec)
      },
    }).catch((reason: unknown) => reason)

    expect(error).not.toBeInstanceOf(UnrecognizedDarwinCliError)
    expect((error as Error).message).toContain('spawn EAGAIN')
  })

  // 布局认不出的那一步发生在核签名、抄盘之前，Linux 上传 platform: 'darwin' 也走得到。
  it.runIf(process.platform !== 'win32')('refuses a Codex outside the official standalone layout as unrecognized without running anything', async () => {
    const home = temporaryDirectory()
    const bin = path.join(home, 'third-party', 'bin')
    write(path.join(bin, 'codex'), '#!/bin/sh\necho third-party\n')
    const runCommand = vi.fn(async () => ({ stdout: '', stderr: '' }))

    const error = await resolveCliCommand('codex', { HOME: home, PATH: bin }, 'trusted-only', {
      arch: process.arch,
      platform: 'darwin',
      npmGlobalRoot: path.join(home, 'missing-node-modules'),
      runCommand,
    }).catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(UnrecognizedDarwinCliError)
    expect((error as Error).message).toBe('该工具并非由星芒安装，星芒无法核对其是否为官方原版，为安全起见未打开。请在首页点击「使用星芒安装」，安装完成后即可打开。')
    expect(runCommand).not.toHaveBeenCalled()
  })

  it.runIf(process.platform !== 'win32')('refuses a Grok link outside the official layouts as unrecognized without running anything', async () => {
    const home = temporaryDirectory()
    const bin = path.join(home, '.grok', 'bin')
    const elsewhere = write(path.join(home, 'third-party', 'grok'), '#!/bin/sh\necho third-party\n')
    fs.mkdirSync(bin, { recursive: true })
    fs.symlinkSync(elsewhere, path.join(bin, 'grok'))
    const runCommand = vi.fn(async () => ({ stdout: '', stderr: '' }))

    const error = await resolveCliCommand('grok', { HOME: home, PATH: bin }, 'trusted-only', {
      platform: 'darwin',
      npmGlobalRoot: path.join(home, 'missing-node-modules'),
      runCommand,
    }).catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(UnrecognizedDarwinCliError)
    expect(runCommand).not.toHaveBeenCalled()
  })

  // resolveCliCommand's darwin cases above all inject a runCommand stub, since no
  // fixture binary here carries a real Developer ID signature codesign would accept.
  // That leaves the shipped default untested, exactly as it was before #37 — this
  // exercises it directly instead, the same way macos-codex-app.ts's equivalent fix
  // does for the Codex.app bundle scan.
  it.runIf(process.platform === 'darwin')('does not hand inherited injection variables to the darwin native verification command', async () => {
    const previousInsert = process.env.DYLD_INSERT_LIBRARIES
    const previousNodeOptions = process.env.NODE_OPTIONS
    process.env.DYLD_INSERT_LIBRARIES = '/tmp/xingmang-not-a-real.dylib'
    process.env.NODE_OPTIONS = '--require /tmp/xingmang-not-a-real.js'
    process.env.XINGMANG_TOOL_INSTALLATION_SENTINEL = 'ordinary-value'
    try {
      const result = await runDarwinNativeVerificationCommand({ executable: '/usr/bin/env', argv: [] })

      // The variables that decide what a child loads before it runs are gone...
      expect(result.stdout).not.toContain('DYLD_INSERT_LIBRARIES')
      expect(result.stdout).not.toContain('xingmang-not-a-real.dylib')
      expect(result.stdout).not.toContain('NODE_OPTIONS')
      // ...while an ordinary variable still survives, proving the environment was
      // filtered rather than simply emptied.
      expect(result.stdout).toContain('XINGMANG_TOOL_INSTALLATION_SENTINEL=ordinary-value')
    } finally {
      delete process.env.XINGMANG_TOOL_INSTALLATION_SENTINEL
      if (previousInsert === undefined) delete process.env.DYLD_INSERT_LIBRARIES
      else process.env.DYLD_INSERT_LIBRARIES = previousInsert
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = previousNodeOptions
    }
  })

  it.runIf(process.platform === 'darwin')('never executes a poisoned Grok source and fails closed on same-target link ABA', async () => {
    const home = temporaryDirectory()
    const bin = path.join(home, '.grok', 'bin')
    const marker = path.join(home, 'source-executed')
    const executable = write(path.join(bin, 'grok-0.2.118'), [
      '#!/bin/sh',
      `touch '${marker}'`,
      'printf "grok 0.2.118\\n"',
      '',
    ].join('\n'))
    const sourceExecutable = fs.realpathSync(executable)
    const canonicalLink = path.join(bin, 'grok')
    const target = path.basename(executable)
    fs.symlinkSync(target, canonicalLink)
    const specs: Array<{ executable: string; argv: readonly string[] }> = []
    let rebuilt = false

    await expect(resolveCliCommand('grok', {
      HOME: home,
      PATH: bin,
    }, 'trusted-only', {
      platform: 'darwin',
      darwinStagingRetention: 'ephemeral',
      runCommand: async (spec) => {
        if (spec.executable === sourceExecutable || spec.argv.includes(sourceExecutable)) {
          throw new Error('poisoned Grok source reached command execution')
        }
        specs.push(spec)
        if (!rebuilt && spec.executable === '/usr/bin/codesign' && spec.argv[0] === '--verify') {
          rebuilt = true
          fs.unlinkSync(canonicalLink)
          fs.symlinkSync(target, canonicalLink)
        }
        if (spec.executable === '/usr/bin/codesign' && spec.argv[0] === '-dv') {
          return {
            stdout: '',
            stderr: [
              'Authority=Developer ID Application: X.AI Corporation (5Y6N3AJ54S)',
              'TeamIdentifier=5Y6N3AJ54S',
            ].join('\n'),
          }
        }
        if (spec.argv[0] === '--version') return { stdout: 'grok 0.2.118\n', stderr: '' }
        return { stdout: '', stderr: '' }
      },
    })).rejects.toThrow(/发生变化/)

    const stagedExecutable = specs[0]?.argv.at(-1)
    expect(rebuilt).toBe(true)
    expect(stagedExecutable).toEqual(expect.any(String))
    expect(stagedExecutable).not.toBe(sourceExecutable)
    expect(fs.existsSync(marker)).toBe(false)
    expect(fs.existsSync(path.dirname(stagedExecutable!))).toBe(false)
  })

  it.runIf(process.platform === 'darwin')('returns a private Grok executable that is unchanged when the verified source is replaced later', async () => {
    const home = temporaryDirectory()
    const bin = path.join(home, '.grok', 'bin')
    const executable = write(path.join(bin, 'grok-0.2.118'), '#!/bin/sh\n')
    fs.symlinkSync(path.basename(executable), path.join(bin, 'grok'))
    const env = { HOME: home, PATH: bin }
    const command = await resolveCliCommand('grok', env, 'trusted-only', {
      platform: 'darwin',
      runCommand: async (spec) => {
        if (spec.executable === '/usr/bin/codesign' && spec.argv[0] === '-dv') {
          return {
            stdout: '',
            stderr: [
              'Authority=Developer ID Application: X.AI Corporation (5Y6N3AJ54S)',
              'TeamIdentifier=5Y6N3AJ54S',
            ].join('\n'),
          }
        }
        if (spec.argv[0] === '--version') return { stdout: 'grok 0.2.118\n', stderr: '' }
        return { stdout: '', stderr: '' }
      },
    })

    fs.writeFileSync(executable, '#!/bin/sh\necho replaced-source\n', { mode: 0o700 })
    const execution = spawnSync(command.executable, command.argv, { encoding: 'utf8', env })

    expect(command.executable).not.toBe(fs.realpathSync(executable))
    expect({ status: execution.status, stdout: execution.stdout }).toEqual({ status: 0, stdout: '' })
  })

  it.runIf(process.platform === 'darwin')('returns a private Codex executable that is unchanged when the verified source is replaced later', async () => {
    const fixture = codexStandaloneFixture()
    const env = { HOME: fixture.home, PATH: path.dirname(fixture.visibleCommand) }
    const specs: Array<{ executable: string; argv: readonly string[] }> = []
    const command = await resolveCliCommand('codex', env, 'trusted-only', {
      arch: process.arch,
      platform: 'darwin',
      darwinStagingRetention: 'ephemeral',
      runCommand: async (spec) => {
        specs.push(spec)
        return officialCodexResult(fixture, spec)
      },
    })

    fs.writeFileSync(fixture.executablePath, '#!/bin/sh\necho replaced-source\n', { mode: 0o700 })
    const execution = spawnSync(command.executable, command.argv, { encoding: 'utf8', env })

    expect(command.executable).not.toBe(fs.realpathSync(fixture.executablePath))
    expect({ status: execution.status, stdout: execution.stdout }).toEqual({ status: 0, stdout: '' })
    expect(specs).toEqual([
      {
        executable: '/usr/bin/codesign',
        argv: [
          '--verify',
          '--strict',
          '-R=anchor apple generic'
            + ' and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
            + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
            + ' and certificate leaf[subject.OU] = "2DC432GLL2"',
          command.executable,
        ],
      },
      { executable: command.executable, argv: ['--version'] },
    ])
    const stagedDirectory = path.dirname(command.executable)
    expect(command.release).toEqual(expect.any(Function))
    await command.release?.()
    expect(fs.existsSync(stagedDirectory)).toBe(false)
  })

  it.runIf(process.platform === 'darwin')('moves only the verified Codex entry and standalone tree into one exclusive Trash directory', async () => {
    const fixture = codexStandaloneFixture({ quotedPaths: true, absoluteCodexHome: true })
    const { installation, selection } = await verifiedStandalone(fixture)
    const hostBefore = linkedFileSnapshot(fixture.hostLink)
    const unrelatedBefore = linkedFileSnapshot(fixture.unrelatedLink)
    const capability = cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: selection,
    })

    expect(capability).toMatchObject({
      available: false,
      reason: expect.stringContaining('standalone'),
      manualCommand: expect.any(String),
    })
    const result = spawnSync('/bin/sh', ['-c', capability.manualCommand!], {
      encoding: 'utf8',
      env: { HOME: fixture.home, PATH: path.join(fixture.home, 'poisoned-path') },
    })
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' })

    const trashEntries = fs.readdirSync(path.join(fixture.home, '.Trash'))
    expect(trashEntries).toHaveLength(1)
    const trashDirectory = path.join(fixture.home, '.Trash', trashEntries[0])
    expect(fs.statSync(trashDirectory).isDirectory()).toBe(true)
    expect(fs.readdirSync(trashDirectory).sort()).toEqual(['codex', 'standalone'])
    expect(fs.lstatSync(path.join(trashDirectory, 'codex')).isSymbolicLink()).toBe(true)
    expect(fs.statSync(path.join(trashDirectory, 'standalone')).isDirectory()).toBe(true)
    expect(fs.existsSync(fixture.visibleCommand)).toBe(false)
    expect(fs.existsSync(fixture.standaloneRoot)).toBe(false)
    expect(linkedFileSnapshot(fixture.hostLink)).toEqual(hostBefore)
    expect(linkedFileSnapshot(fixture.unrelatedLink)).toEqual(unrelatedBefore)
    expect(capability.manualCommand).not.toMatch(/\b(?:rm|sudo|spctl)\b|[*?\[\]]/)
  })

  it.runIf(process.platform === 'darwin')('does not trust a native executable without a complete verified standalone selection', async () => {
    const fixture = codexStandaloneFixture()
    const { installation } = await verifiedStandalone(fixture)

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
    })).toMatchObject({ available: false, manualCommand: null })
  })

  it.runIf(process.platform === 'darwin')('rejects an installation command path that differs from an otherwise valid verified selection', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)

    expect(cliUninstallCapability('codex', {
      ...installation,
      commandPath: path.join(fixture.home, '.local', 'bin', 'different-codex'),
    }, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: selection,
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects a requested executable path that differs from an otherwise valid installation', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        requestedExecutablePath: path.join(fixture.home, '.local', 'bin', 'different-codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects a relative Codex Home while all derived release paths remain consistent', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const codexHome = 'relative-codex-home'
    const releaseRoot = path.posix.join(
      codexHome,
      'packages',
      'standalone',
      'releases',
      `${selection.version}-${selection.target}`,
    )

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        codexHome,
        releaseRoot,
        executablePath: path.posix.join(releaseRoot, 'bin', 'codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects a NUL-containing Codex Home while all derived release paths remain consistent', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const codexHome = `${selection.codexHome}\0suffix`
    const releaseRoot = path.posix.join(
      codexHome,
      'packages',
      'standalone',
      'releases',
      `${selection.version}-${selection.target}`,
    )

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        codexHome,
        releaseRoot,
        executablePath: path.posix.join(releaseRoot, 'bin', 'codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects an invalid version even when release and executable paths use that version', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const version = 'not-a-version'
    const releaseRoot = path.posix.join(
      selection.codexHome,
      'packages',
      'standalone',
      'releases',
      `${version}-${selection.target}`,
    )

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        version,
        releaseRoot,
        executablePath: path.posix.join(releaseRoot, 'bin', 'codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects an invalid target even when release and executable paths use that target', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const target = 'aarch64-unknown-linux-gnu'
    const releaseRoot = path.posix.join(
      selection.codexHome,
      'packages',
      'standalone',
      'releases',
      `${selection.version}-${target}`,
    )

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        target,
        releaseRoot,
        executablePath: path.posix.join(releaseRoot, 'bin', 'codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects a verified selection whose entry is not bin/codex', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        executablePath: path.join(selection.releaseRoot, 'bin', 'codex-code-mode-host'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects a verified selection outside packages/standalone/releases', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const wrongRelease = path.join(selection.codexHome, 'packages', 'releases', path.basename(selection.releaseRoot))

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        releaseRoot: wrongRelease,
        executablePath: path.join(wrongRelease, 'bin', 'codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects current/bin even when it resolves to a verified release', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        releaseRoot: fixture.currentLink,
        executablePath: path.join(fixture.currentLink, 'bin', 'codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects extra path components below a verified release', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        executablePath: path.join(selection.releaseRoot, 'bin', 'tools', 'codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects a target architecture inconsistent with the verified release directory', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const otherTarget = selection.target === 'aarch64-apple-darwin'
      ? 'x86_64-apple-darwin'
      : 'aarch64-apple-darwin'

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: { ...selection, target: otherTarget },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects a version inconsistent with the verified release directory', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: { ...selection, version: '0.147.0' },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('rejects a verified release path that escapes Codex Home', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const escapedRelease = path.join(fixture.home, 'outside', path.basename(selection.releaseRoot))

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: {
        ...selection,
        releaseRoot: escapedRelease,
        executablePath: path.join(escapedRelease, 'bin', 'codex'),
      },
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('never offers a Darwin standalone command on another platform', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)

    expect(cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'linux',
      verifiedDarwinStandalone: selection,
    }).manualCommand).toBeNull()
  })

  it.runIf(process.platform === 'darwin')('stops with a nonzero status before moving standalone when the Codex entry move fails', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const capability = cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: selection,
    })
    fs.unlinkSync(fixture.visibleCommand)

    const result = spawnSync('/bin/sh', ['-c', capability.manualCommand!], {
      encoding: 'utf8',
      env: { HOME: fixture.home, PATH: '' },
    })

    expect(result.status).not.toBe(0)
    expect(fs.statSync(fixture.standaloneRoot).isDirectory()).toBe(true)
    const trashEntries = fs.readdirSync(path.join(fixture.home, '.Trash'))
    expect(trashEntries).toHaveLength(1)
    expect(fs.readdirSync(path.join(fixture.home, '.Trash', trashEntries[0]))).toEqual([])
  })

  it.runIf(process.platform === 'darwin')('returns a nonzero status when moving the verified standalone tree fails', async () => {
    const fixture = codexStandaloneFixture()
    const { installation, selection } = await verifiedStandalone(fixture)
    const capability = cliUninstallCapability('codex', installation, {
      homeDirectory: fixture.home,
      platform: 'darwin',
      verifiedDarwinStandalone: selection,
    })
    const preservedStandalone = path.join(path.dirname(fixture.standaloneRoot), 'preserved-standalone')
    fs.renameSync(fixture.standaloneRoot, preservedStandalone)

    const result = spawnSync('/bin/sh', ['-c', capability.manualCommand!], {
      encoding: 'utf8',
      env: { HOME: fixture.home, PATH: '' },
    })

    expect(result.status).not.toBe(0)
    expect(fs.statSync(preservedStandalone).isDirectory()).toBe(true)
    const trashEntries = fs.readdirSync(path.join(fixture.home, '.Trash'))
    expect(trashEntries).toHaveLength(1)
    const trashDirectory = path.join(fixture.home, '.Trash', trashEntries[0])
    expect(fs.readdirSync(trashDirectory)).toEqual(['codex'])
    expect(fs.lstatSync(path.join(trashDirectory, 'codex')).isSymbolicLink()).toBe(true)
  })

  it('does not invent a command for an unknown native Codex layout', () => {
    expect(cliUninstallCapability('codex', {
      commandPath: '/opt/custom/codex',
      installDirectory: '/opt/custom',
      packageRoot: null,
      npmPrefix: null,
      source: 'native',
    }, {
      homeDirectory: '/Users/tester',
      platform: 'darwin',
    })).toMatchObject({ available: false, manualCommand: null })
  })

  it('derives the Windows npm root without executing npm from the elevated process', async () => {
    const queryNpmRoot = vi.fn(async () => 'must-not-run')
    await expect(resolveNpmGlobalRoot(
      'C:\\Users\\tester\\AppData\\Roaming\\npm\\npm.cmd',
      {},
      queryNpmRoot,
      'win32',
    )).resolves.toBe('C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules')
    expect(queryNpmRoot).not.toHaveBeenCalled()
  })

  it('finds a Codex package beside a Hermes npm shim', async () => {
    const prefix = path.join(temporaryDirectory(), 'hermes', 'node')
    const commandPath = write(path.join(prefix, 'codex.cmd'), '@echo off\n')
    const packageRoot = npmPackage(prefix, '@openai/codex', 'codex')

    await expect(resolveCliInstallation('codex', {
      env: { PATH: prefix },
      executablePath: commandPath,
      npmGlobalRoot: path.join(prefix, 'node_modules'),
    })).resolves.toMatchObject({
      commandPath: path.resolve(commandPath),
      installDirectory: fs.realpathSync(packageRoot),
      packageRoot: fs.realpathSync(packageRoot),
      npmPrefix: path.resolve(prefix),
      packageVersion: '1.2.3',
      source: 'npm',
    })
  })

  it('uses APPDATA and npm_config_prefix package roots', async () => {
    const home = temporaryDirectory()
    const appDataPrefix = path.join(home, 'AppData', 'Roaming', 'npm')
    const customPrefix = path.join(home, 'custom-node')
    const codexCommand = write(path.join(appDataPrefix, 'codex.cmd'))
    const geminiCommand = write(path.join(customPrefix, 'gemini.cmd'))
    const codexRoot = npmPackage(appDataPrefix, '@openai/codex', 'codex')
    const geminiRoot = npmPackage(customPrefix, '@google/gemini-cli', 'gemini')

    await expect(resolveCliInstallation('codex', {
      env: { PATH: appDataPrefix, APPDATA: path.join(home, 'AppData', 'Roaming') },
      executablePath: codexCommand,
      npmGlobalRoot: path.join(appDataPrefix, 'missing-root'),
    })).resolves.toMatchObject({ packageRoot: fs.realpathSync(codexRoot), source: 'npm' })
    await expect(resolveCliInstallation('gemini', {
      env: { PATH: customPrefix, npm_config_prefix: customPrefix },
      executablePath: geminiCommand,
      npmGlobalRoot: path.join(customPrefix, 'missing-root'),
    })).resolves.toMatchObject({ packageRoot: fs.realpathSync(geminiRoot), source: 'npm' })
  })

  it('falls back to the native Grok executable directory', async () => {
    const bin = path.join(temporaryDirectory(), '.grok', 'bin')
    const executable = write(path.join(bin, 'grok.exe'))

    await expect(resolveCliInstallation('grok', {
      env: { PATH: bin },
      executablePath: executable,
      npmGlobalRoot: path.join(bin, 'missing-node-modules'),
    })).resolves.toMatchObject({
      commandPath: path.resolve(executable),
      installDirectory: fs.realpathSync.native(bin),
      packageRoot: null,
      source: 'native',
    })
  })

  it('prefers an explicitly installed Grok executable over an older PATH copy', async () => {
    const directory = temporaryDirectory()
    const oldBin = path.join(directory, 'managed', 'grok')
    const userBin = path.join(directory, 'home', '.grok', 'bin')
    write(path.join(oldBin, 'grok.exe'))
    const installedExecutable = write(path.join(userBin, 'grok.exe'))

    await expect(resolveCliInstallation('grok', {
      env: { PATH: oldBin },
      executablePath: installedExecutable,
      npmGlobalRoot: path.join(directory, 'missing-node-modules'),
      platform: 'win32',
    })).resolves.toMatchObject({
      commandPath: path.resolve(installedExecutable),
      installDirectory: fs.realpathSync.native(userBin),
      source: 'native',
    })
  })

  it('executes the native Claude package bin directly on macOS despite its .exe suffix', async () => {
    const directory = temporaryDirectory()
    const prefix = path.join(directory, 'Cli', 'npm')
    const binDirectory = path.join(prefix, 'bin')
    const commandPath = write(path.join(binDirectory, 'claude'), '#!/bin/sh\n')
    const packageRoot = path.join(prefix, 'lib', 'node_modules', '@anthropic-ai', 'claude-code')
    write(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-code',
      version: '2.1.251',
      bin: { claude: 'bin/claude.exe' },
    }))
    const nativeBin = path.join(packageRoot, 'bin', 'claude.exe')
    fs.mkdirSync(path.dirname(nativeBin), { recursive: true })
    fs.writeFileSync(nativeBin, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]), { mode: 0o700 })

    const command = await resolveCliCommand('claude', {
      HOME: directory,
      PATH: binDirectory,
    }, 'same-user', { platform: 'darwin', executablePath: commandPath })

    expect(command).toEqual({
      executable: fs.realpathSync(nativeBin),
      argv: [],
    })
    expect(command.executable).not.toBe(process.execPath)
    expect(command.argv).not.toContain(fs.realpathSync(nativeBin))
    expect(commandPath).toBeTruthy()
  })

  it('uses Claude Code cli-wrapper.cjs when the native optional dependency is missing', async () => {
    const directory = temporaryDirectory()
    const prefix = path.join(directory, 'Cli', 'npm')
    const binDirectory = path.join(prefix, 'bin')
    write(path.join(binDirectory, 'claude'), '#!/bin/sh\n')
    write(path.join(binDirectory, 'node'), '#!/bin/sh\n')
    const packageRoot = path.join(prefix, 'lib', 'node_modules', '@anthropic-ai', 'claude-code')
    write(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-code',
      version: '2.1.251',
      bin: { claude: 'bin/claude.exe' },
    }))
    write(path.join(packageRoot, 'bin', 'claude.exe'), 'echo "native binary not installed"\n')
    const fallback = write(path.join(packageRoot, 'cli-wrapper.cjs'), '#!/usr/bin/env node\n')

    const command = await resolveCliCommand('claude', {
      HOME: directory,
      PATH: binDirectory,
    }, 'same-user', { platform: 'darwin', executablePath: path.join(binDirectory, 'claude') })

    expect(command).toEqual({
      executable: path.resolve(path.join(binDirectory, 'node')),
      argv: [fs.realpathSync(fallback)],
    })
  })

  it.runIf(process.platform !== 'win32')('pins a natively installed macOS Claude Code to Anthropic\'s Developer ID', async () => {
    const directory = temporaryDirectory()
    const binDirectory = path.join(directory, '.local', 'bin')
    const commandPath = write(path.join(binDirectory, 'claude'), '#!/bin/sh\n')
    const specs: Array<{ executable: string; argv: readonly string[] }> = []

    const command = await resolveCliCommand('claude', {
      HOME: directory,
      PATH: binDirectory,
    }, 'same-user', {
      platform: 'darwin',
      executablePath: commandPath,
      // The host's own global npm (a CI image or a developer machine with Claude Code
      // installed through npm) must not decide which installation this fixture resolves.
      npmGlobalRoot: path.join(directory, 'missing-node-modules'),
      runCommand: async (spec) => {
        specs.push(spec)
        return { stdout: '', stderr: '' }
      },
    })

    expect(command).toEqual({ executable: fs.realpathSync(commandPath), argv: [] })
    expect(specs).toEqual([
      {
        executable: '/usr/bin/codesign',
        argv: [
          '--verify',
          '--strict',
          '-R=anchor apple generic'
            + ' and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
            + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
            + ' and certificate leaf[subject.OU] = "Q6L2SF6YDW"',
          command.executable,
        ],
      },
    ])
  })

  it.runIf(process.platform !== 'win32')('refuses to launch a native macOS Claude Code that is not Anthropic\'s build', async () => {
    const directory = temporaryDirectory()
    const binDirectory = path.join(directory, '.local', 'bin')
    const commandPath = write(path.join(binDirectory, 'claude'), '#!/bin/sh\n')

    await expect(resolveCliCommand('claude', {
      HOME: directory,
      PATH: binDirectory,
    }, 'same-user', {
      platform: 'darwin',
      executablePath: commandPath,
      npmGlobalRoot: path.join(directory, 'missing-node-modules'),
      runCommand: async () => {
        throw new Error('code object is not signed at all')
      },
    })).rejects.toThrow('Anthropic Developer ID')
  })

  it('normalizes a verified npm shim to node plus the package bin', async () => {
    const directory = temporaryDirectory()
    const prefix = path.join(directory, 'hermes', 'node')
    write(path.join(prefix, process.platform === 'win32' ? 'codex.cmd' : 'codex'))
    const node = write(path.join(prefix, process.platform === 'win32' ? 'node.exe' : 'node'))
    const packageRoot = npmPackage(prefix, '@openai/codex', 'codex')

    const command = await resolveCliCommand('codex', { PATH: prefix, HOME: directory })

    expect(command.executable).toBe(path.resolve(node))
    expect(command.argv).toEqual([fs.realpathSync(path.join(packageRoot, 'bin', 'codex.js'))])
  })

  // 第三十四批 A：Mac 上客户自己那份 Node.js 太旧时，开工具用本软件代下的那份。
  it('runs a JavaScript CLI with node from the preferred directories before its own', async () => {
    const directory = temporaryDirectory()
    const prefix = path.join(directory, 'hermes', 'node')
    write(path.join(prefix, process.platform === 'win32' ? 'codex.cmd' : 'codex'))
    write(path.join(prefix, process.platform === 'win32' ? 'node.exe' : 'node'))
    const packageRoot = npmPackage(prefix, '@openai/codex', 'codex')
    const preferred = path.join(directory, 'Runtime', 'node', 'bin')
    const preferredNode = write(path.join(preferred, process.platform === 'win32' ? 'node.exe' : 'node'))

    const command = await resolveCliCommand('codex', { PATH: prefix, HOME: directory }, 'same-user', {
      nodeDirectories: [preferred],
    })

    expect(command.executable).toBe(path.resolve(preferredNode))
    expect(command.argv).toEqual([fs.realpathSync(path.join(packageRoot, 'bin', 'codex.js'))])
  })

  it.skipIf(process.platform === 'win32')('runs npm root --global with node from the preferred directories first', async () => {
    const queryNpmRoot = vi.fn(async (_npm: string, env: NodeJS.ProcessEnv) => {
      expect(env.PATH?.split(path.delimiter)[0]).toBe('/preferred/node/bin')
      return '/prefix/lib/node_modules'
    })
    await expect(resolveNpmGlobalRoot('/usr/local/bin/npm', { PATH: '/usr/local/bin', HOME: '/Users/tester' }, queryNpmRoot, 'darwin', [
      '/preferred/node/bin',
    ])).resolves.toBe('/prefix/lib/node_modules')
    expect(queryNpmRoot).toHaveBeenCalledOnce()
  })

  it('rejects oversized package manifests before parsing them', () => {
    const packageRoot = path.join(temporaryDirectory(), 'oversized-package')
    write(path.join(packageRoot, 'package.json'), ' '.repeat(256 * 1024 + 1))

    expect(verifiedPackageRoot(packageRoot, '@openai/codex')).toBeNull()
  })
})

describe('npm global root lookup', () => {
  function deferred() {
    let resolve: (value: string | null) => void = () => undefined
    const promise = new Promise<string | null>((settle) => { resolve = settle })
    return { promise, resolve }
  }

  it('asks npm once for the same npm and PATH', async () => {
    const queryNpmRoot = vi.fn(async () => '/prefix/lib/node_modules')
    const lookup = createNpmGlobalRootLookup({ platform: 'linux', queryNpmRoot, readIdentity: async () => 'same npm' })

    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).resolves.toBe('/prefix/lib/node_modules')
    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).resolves.toBe('/prefix/lib/node_modules')
    expect(queryNpmRoot).toHaveBeenCalledOnce()
  })

  it('shares one question between lookups that overlap', async () => {
    const answer = deferred()
    const queryNpmRoot = vi.fn(() => answer.promise)
    const lookup = createNpmGlobalRootLookup({ platform: 'darwin', queryNpmRoot, readIdentity: async () => 'same npm' })

    const first = lookup.resolve('/opt/homebrew/bin/npm', { PATH: '/opt/homebrew/bin' })
    const second = lookup.resolve('/opt/homebrew/bin/npm', { PATH: '/opt/homebrew/bin' })
    await vi.waitFor(() => expect(queryNpmRoot).toHaveBeenCalledOnce())
    answer.resolve('/opt/homebrew/lib/node_modules')

    await expect(Promise.all([first, second])).resolves.toEqual([
      '/opt/homebrew/lib/node_modules',
      '/opt/homebrew/lib/node_modules',
    ])
    expect(queryNpmRoot).toHaveBeenCalledOnce()
  })

  it('asks again once the npm file or the user npm config is not the same any more', async () => {
    let identity = 'npm 10.9.2'
    const queryNpmRoot = vi.fn(async () => '/prefix/lib/node_modules')
    const lookup = createNpmGlobalRootLookup({ platform: 'linux', queryNpmRoot, readIdentity: async () => identity })

    await lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })
    identity = 'npm 11.0.0'
    await lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })
    await lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })
    expect(queryNpmRoot).toHaveBeenCalledTimes(2)
  })

  it('asks separately when a different node would run the same npm', async () => {
    const queryNpmRoot = vi.fn(async (_npm: string, env: NodeJS.ProcessEnv) => (
      env.PATH?.startsWith('/preferred/node/bin') ? '/preferred/lib/node_modules' : '/usr/lib/node_modules'
    ))
    const lookup = createNpmGlobalRootLookup({ platform: 'linux', queryNpmRoot, readIdentity: async () => 'same npm' })

    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).resolves.toBe('/usr/lib/node_modules')
    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' }, ['/preferred/node/bin']))
      .resolves.toBe('/preferred/lib/node_modules')
    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' }, ['/preferred/node/bin']))
      .resolves.toBe('/preferred/lib/node_modules')
    expect(queryNpmRoot).toHaveBeenCalledTimes(2)
  })

  it('does not keep an answer npm could not give', async () => {
    const queryNpmRoot = vi.fn<(npm: string, env: NodeJS.ProcessEnv) => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('npm crashed'))
      .mockResolvedValue('/prefix/lib/node_modules')
    const lookup = createNpmGlobalRootLookup({ platform: 'linux', queryNpmRoot, readIdentity: async () => 'same npm' })

    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).resolves.toBeNull()
    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).rejects.toThrow('npm crashed')
    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).resolves.toBe('/prefix/lib/node_modules')
    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).resolves.toBe('/prefix/lib/node_modules')
    expect(queryNpmRoot).toHaveBeenCalledTimes(3)
  })

  it('asks every time when it cannot tell whether npm is still the same', async () => {
    const queryNpmRoot = vi.fn(async () => '/prefix/lib/node_modules')
    const lookup = createNpmGlobalRootLookup({ platform: 'linux', queryNpmRoot, readIdentity: async () => null })

    await lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })
    await lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })
    expect(queryNpmRoot).toHaveBeenCalledTimes(2)
  })

  it('starts over after forget, even while the earlier question is still out', async () => {
    const stale = deferred()
    const queryNpmRoot = vi.fn<(npm: string, env: NodeJS.ProcessEnv) => Promise<string | null>>()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue('/new-node/lib/node_modules')
    const lookup = createNpmGlobalRootLookup({ platform: 'linux', queryNpmRoot, readIdentity: async () => 'same npm' })

    const beforeInstall = lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })
    await vi.waitFor(() => expect(queryNpmRoot).toHaveBeenCalledOnce())
    lookup.forget()
    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).resolves.toBe('/new-node/lib/node_modules')
    stale.resolve('/old-node/lib/node_modules')
    await expect(beforeInstall).resolves.toBe('/old-node/lib/node_modules')

    await expect(lookup.resolve('/usr/bin/npm', { PATH: '/usr/bin' })).resolves.toBe('/new-node/lib/node_modules')
    expect(queryNpmRoot).toHaveBeenCalledTimes(2)
  })

  it('never runs npm on Windows', async () => {
    const queryNpmRoot = vi.fn(async () => 'must-not-run')
    const readIdentity = vi.fn(async () => 'same npm')
    const lookup = createNpmGlobalRootLookup({ platform: 'win32', queryNpmRoot, readIdentity })

    await expect(lookup.resolve('C:\\Users\\tester\\AppData\\Roaming\\npm\\npm.cmd', {}))
      .resolves.toBe('C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules')
    expect(queryNpmRoot).not.toHaveBeenCalled()
    expect(readIdentity).not.toHaveBeenCalled()
  })

  it('only uses the effective npm environment for same-user Windows lookups, without launching npm', async () => {
    const npm = 'C:\\Program Files\\nodejs\\npm.cmd'
    const env = { Npm_Config_Prefix: '${LOCALAPPDATA}\\bin', LocalAppData: 'D:\\用户' }
    const queryNpmRoot = vi.fn(async () => 'must-not-run')
    const options = { platform: 'win32', queryNpmRoot } as const
    const sameUser = createNpmGlobalRootLookup({ ...options, windowsExecutionMode: 'same-user' })
    await expect(sameUser.resolve(npm, env)).resolves.toBe('D:\\用户\\bin\\node_modules')
    await expect(sameUser.resolve(npm, { npm_config_prefix: 'E:\\tools' })).resolves.toBe('E:\\tools\\node_modules')
    await expect(sameUser.resolve(npm, { NPM_CONFIG_PREFIX: 'relative' })).resolves.toBeNull()
    await expect(sameUser.resolve(null, env)).resolves.toBeNull()

    const elevated = createNpmGlobalRootLookup({ ...options, windowsExecutionMode: 'trusted-only' })
    await expect(elevated.resolve(npm, env)).resolves.toBe('C:\\Program Files\\nodejs\\node_modules')
    await expect(createNpmGlobalRootLookup(options).resolve(npm, env)).resolves.toBe('C:\\Program Files\\nodejs\\node_modules')
    expect(queryNpmRoot).not.toHaveBeenCalled()
  })

  it.runIf(process.platform === 'win32')('defaults to the Node runtime directory when the Windows npm shim is installed separately', async () => {
    const root = fs.realpathSync(temporaryDirectory())
    const shim = path.join(root, 'shims')
    const runtime = path.join(root, 'runtime')
    const npm = write(path.join(shim, 'npm.cmd'))
    write(path.join(runtime, 'node.exe'))
    const env = { HOME: root, PATH: runtime }
    const queryNpmRoot = vi.fn(async () => 'must-not-run')
    const lookup = createNpmGlobalRootLookup({ windowsExecutionMode: 'same-user', queryNpmRoot })

    await expect(lookup.resolve(npm, env)).resolves.toBe(path.join(runtime, 'node_modules'))
    write(path.join(shim, 'node.exe'))
    await expect(lookup.resolve(npm, env)).resolves.toBe(path.join(shim, 'node_modules'))
    expect(queryNpmRoot).not.toHaveBeenCalled()
  })

  it('tells a replaced npm or an edited user npm config apart by the files themselves', async () => {
    const root = fs.realpathSync(temporaryDirectory())
    const home = path.join(root, 'home')
    const bin = path.join(root, 'bin')
    const npm = write(path.join(bin, 'npm'), '#!/bin/sh\n')
    fs.mkdirSync(home, { recursive: true })
    const env = { PATH: bin, HOME: home }
    const queryNpmRoot = vi.fn(async () => path.join(root, 'lib', 'node_modules'))
    const lookup = createNpmGlobalRootLookup({ platform: 'linux', queryNpmRoot })

    await lookup.resolve(npm, env)
    await lookup.resolve(npm, env)
    expect(queryNpmRoot).toHaveBeenCalledTimes(1)

    // `npm config set prefix` 写的是用户自己的 .npmrc。
    write(path.join(home, '.npmrc'), `prefix=${path.join(home, '.npm-global')}\n`)
    await lookup.resolve(npm, env)
    await lookup.resolve(npm, env)
    expect(queryNpmRoot).toHaveBeenCalledTimes(2)

    // 升级 npm、重装 Node.js 是换一个新文件上去，修改时间可能一模一样。
    const { mtime } = fs.statSync(npm)
    const replacement = write(path.join(bin, 'npm.next'), '#!/bin/sh\n')
    fs.utimesSync(replacement, mtime, mtime)
    fs.renameSync(replacement, npm)
    await lookup.resolve(npm, env)
    await lookup.resolve(npm, env)
    expect(queryNpmRoot).toHaveBeenCalledTimes(3)

    fs.rmSync(npm)
    await lookup.resolve(npm, env)
    await lookup.resolve(npm, env)
    expect(queryNpmRoot).toHaveBeenCalledTimes(5)
  })
})

describe('resume-last launch arguments', () => {
  // 2026-09-22 在沙箱空 HOME 里按名单推荐版本用 --help 核实过每一条:
  // claude 2.1.277 / codex 0.155.1 / gemini 0.60.0 / grok 1.0.40。
  it('maps every provider to the flag that continues the current directory', () => {
    expect(cliResumeLastArgv('claude')).toEqual(['--continue'])
    expect(cliResumeLastArgv('codex')).toEqual(['resume', '--last'])
    expect(cliResumeLastArgv('gemini')).toEqual(['--resume', 'latest'])
    expect(cliResumeLastArgv('grok')).toEqual(['--continue'])
  })

  // npm 安装的 CLI 由 node 加载入口脚本,所以续接参数必须接在入口之后,
  // Codex 的子命令也要排在它自己的入口后面。
  it('appends the flag after the entry argv the resolver produced', () => {
    expect(cliLaunchArgv('codex', ['/managed/codex/bin/codex.js'], 'resumeLast'))
      .toEqual(['/managed/codex/bin/codex.js', 'resume', '--last'])
    expect(cliLaunchArgv('claude', [], 'resumeLast')).toEqual(['--continue'])
  })

  // resume --last 在上游还按连接名过滤,切过账号就找不到;按 id 接不看连接名。
  it('resumes a verified Codex record by id instead of the latest one under the current connection', () => {
    const entry = ['/managed/codex/bin/codex.js']

    expect(cliLaunchArgv('codex', entry, 'resumeLast', { resumeSessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' }))
      .toEqual([...entry, 'resume', '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b'])
    expect(cliLaunchArgv('codex', entry, 'resumeLast', { installedVersion: '0.156.1', resumeSessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' }))
      .toEqual([...entry, '--no-daemon', 'resume', '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b'])
    expect(cliLaunchArgv('codex', entry, 'resumeLast', { resumeSessionId: null }))
      .toEqual([...entry, 'resume', '--last'])
  })

  // 0.2.25 S1：记录页上点哪条接哪条，Claude Code 和 Grok CLI 也按编号接（推荐版 --help 核过）。
  it('resumes a verified Claude Code or Grok CLI record by id with --resume', () => {
    const entry = ['/managed/cli.js']

    expect(cliLaunchArgv('claude', entry, 'resumeLast', { resumeSessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' }))
      .toEqual([...entry, '--resume', '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b'])
    expect(cliLaunchArgv('grok', entry, 'resumeLast', { resumeSessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' }))
      .toEqual([...entry, '--resume', '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b'])
    expect(cliLaunchArgv('claude', entry, 'resumeLast', { resumeSessionId: null })).toEqual([...entry, '--continue'])
    expect(cliLaunchArgv('grok', entry, 'resumeLast', { resumeSessionId: null })).toEqual([...entry, '--continue'])
  })

  it('ignores a session id for a new conversation and for the retired Gemini CLI', () => {
    const entry = ['/managed/cli.js']

    expect(cliLaunchArgv('codex', entry, 'new', { resumeSessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' })).toEqual(entry)
    expect(cliLaunchArgv('claude', entry, 'new', { resumeSessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' })).toEqual(entry)
    expect(cliLaunchArgv('gemini', entry, 'resumeLast', { resumeSessionId: '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b' })).toEqual([...entry, '--resume', 'latest'])
  })

  // claude 和 grok 的 --resume 收到不是编号的字会当成搜索词或标题去找，所以三家都只放 UUID。
  it('refuses a session id that is not a bare UUID for every tool that resumes by id', () => {
    for (const provider of ['codex', 'claude', 'grok'] as const) {
      for (const bad of ['--last', `${provider}:0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b`, '0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b --yolo', '../../etc', '', '--dangerously-skip-permissions']) {
        expect(() => cliLaunchArgv(provider, [], 'resumeLast', { resumeSessionId: bad })).toThrow('会话 ID 格式错误')
      }
    }
    expect(isCliSessionUuid('0199a3c2-7b1e-7d40-9f5a-2c3d4e5f6a7b'.toUpperCase())).toBe(true)
  })

  it('leaves the entry argv untouched for a new conversation', () => {
    const argv = ['/managed/claude/cli-wrapper.cjs']

    const launched = cliLaunchArgv('claude', argv, 'new')

    expect(launched).toEqual(argv)
    expect(launched).not.toBe(argv)
  })

  // 0.157.0 默认自动起后台服务,宿主有不许脱离的 Job Object 时直接报错退出;
  // macOS 上不报错,但退出 Codex 后服务照样常驻。
  it('starts Codex without the background server when the version supports it', () => {
    const entry = ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js']

    expect(cliLaunchArgv('codex', entry, 'new', { installedVersion: '0.157.0' }))
      .toEqual([...entry, '--no-daemon'])
    expect(cliLaunchArgv('codex', entry, 'resumeLast', { installedVersion: 'codex-cli 0.156.1' }))
      .toEqual([...entry, '--no-daemon', 'resume', '--last'])
    // macOS 的独立版 Codex 没有入口脚本,参数直接跟在可执行文件后面。
    expect(cliLaunchArgv('codex', [], 'resumeLast', { installedVersion: 'codex-cli 0.158.0' }))
      .toEqual(['--no-daemon', 'resume', '--last'])
  })

  it('keeps the upstream launch where --no-daemon is unknown or unnecessary', () => {
    const entry = ['/managed/codex/bin/codex.js']

    expect(cliLaunchArgv('codex', entry, 'new', { installedVersion: '0.155.1' })).toEqual(entry)
    expect(cliLaunchArgv('codex', entry, 'new', { installedVersion: null })).toEqual(entry)
    expect(cliLaunchArgv('codex', entry, 'new')).toEqual(entry)
    expect(cliLaunchArgv('claude', entry, 'new', { installedVersion: '2.1.277' })).toEqual(entry)
  })

  it('recognizes the first Codex release that accepts --no-daemon', () => {
    expect(codexSupportsNoDaemon('0.156.0')).toBe(true)
    expect(codexSupportsNoDaemon('0.158.0-alpha.13')).toBe(true)
    expect(codexSupportsNoDaemon('0.156.0-alpha.3')).toBe(false)
    expect(codexSupportsNoDaemon('0.155.1')).toBe(false)
    expect(codexSupportsNoDaemon('无法读取版本')).toBe(false)
    expect(codexSupportsNoDaemon(undefined)).toBe(false)
  })
})

describe('native CLI install discovery', () => {
  it('anchors the native bin directory under the home each platform reports', () => {
    // Path separators follow the host's path module, so gate the exact-string
    // check to POSIX and assert only the branch selection cross-platform.
    if (process.platform !== 'win32') {
      expect(nativeInstallBinDirectories({ HOME: '/home/tester' }, 'linux'))
        .toEqual([path.resolve('/home/tester/.local/bin')])
    }
    // Windows reads USERPROFILE; the other platforms read HOME.
    expect(nativeInstallBinDirectories({ USERPROFILE: '/win-home', HOME: '/posix-home' }, 'win32')[0])
      .toContain('win-home')
    expect(nativeInstallBinDirectories({ USERPROFILE: '/win-home', HOME: '/posix-home' }, 'linux')[0])
      .toContain('posix-home')
  })

  it('classifies an install by where its launcher lives', () => {
    const home = temporaryDirectory()
    // Windows reads USERPROFILE and the others read HOME; set both so the
    // fixture home wins on whichever platform runs the suite.
    const env = { HOME: home, USERPROFILE: home }
    const npm = {
      commandPath: path.join(home, 'node', 'bin', 'claude'),
      installDirectory: path.join(home, 'node', 'lib', 'node_modules', '@anthropic-ai', 'claude-code'),
      packageRoot: path.join(home, 'node', 'lib', 'node_modules', '@anthropic-ai', 'claude-code'),
      npmPrefix: path.join(home, 'node'),
      source: 'npm' as const,
    }
    const native = {
      commandPath: path.join(home, '.local', 'bin', 'claude'),
      installDirectory: path.join(home, '.local', 'bin'),
      packageRoot: null,
      npmPrefix: null,
      source: 'native' as const,
    }
    const other = { ...native, commandPath: '/opt/tools/claude', installDirectory: '/opt/tools' }

    expect(classifyCliInstallDisplaySource(npm, { env, platform: process.platform })).toBe('npm')
    expect(classifyCliInstallDisplaySource(native, { env, platform: process.platform })).toBe('native')
    expect(classifyCliInstallDisplaySource(other, { env, platform: process.platform })).toBe('path')
  })

  it('discovers a native install in ~/.local/bin even when it is off PATH', async () => {
    const home = temporaryDirectory()
    const emptyBin = path.join(home, 'empty-bin')
    fs.mkdirSync(emptyBin, { recursive: true })
    const command = write(path.join(home, '.local', 'bin', 'claude'))
    // Both home variables, for the same reason as the classification test above.
    const env = { HOME: home, USERPROFILE: home, PATH: emptyBin }

    const installation = await resolveCliInstallation('claude', {
      env,
      npmExecutable: '',
      npmGlobalRoot: path.join(home, 'missing-node-modules'),
      platform: process.platform,
    })

    expect(installation).toMatchObject({
      commandPath: path.resolve(command),
      packageRoot: null,
      source: 'native',
    })
    expect(classifyCliInstallDisplaySource(installation!, { env, platform: process.platform }))
      .toBe('native')
  })
})

describe('cliLaunchArgv with random inputs', () => {
  // The promise: whatever session id reaches the argv builder, a resumed launch
  // either refuses it or appends exactly one fixed flag pair whose value is a
  // bare UUID. Nothing the renderer could have influenced becomes a flag of its own.
  it('never lets anything but a bare UUID follow the resume flag', () => {
    const entry = ['/managed/cli.js']
    const uuid = fc.uuid()
    const anything = fc.oneof(fc.string(), fc.string({ unit: 'binary' }), uuid.map((value) => `--${value}`), uuid.map((value) => `${value} --yolo`))
    fc.assert(fc.property(fc.constantFrom(...(['codex', 'claude', 'grok'] as const)), fc.oneof(uuid, anything), (provider, sessionId) => {
      let argv: string[]
      try {
        argv = cliLaunchArgv(provider, entry, 'resumeLast', { resumeSessionId: sessionId })
      } catch (error) {
        expect((error as Error).message).toBe('会话 ID 格式错误')
        expect(isCliSessionUuid(sessionId)).toBe(false)
        return
      }
      expect(isCliSessionUuid(sessionId)).toBe(true)
      expect(argv).toEqual([...entry, ...(provider === 'codex' ? ['resume'] : ['--resume']), sessionId])
    }))
  })
})
