import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  CommandRunnerError,
  cleanCommandOutput,
  commandEnvironment,
  findExecutable,
  parseWindowsNodeInstallPath,
  readGitChangesOutput,
  redactCommandText,
  isTrustedHighIntegrityExecutable,
  isUserWritablePath,
  runCommand,
  runWithTrustedWindowsProcessEnvironment,
  sanitizeUpstreamDetail,
  stopLiveCommandGroupsAtExit,
  trustedCommandEnvironment,
  windowsSystemExecutable,
} from './command-runner'
import type { WindowsMachinePaths } from './windows-machine-paths'

const testMachinePaths: WindowsMachinePaths = {
  systemRoot: 'D:\\Windows',
  system32: 'D:\\Windows\\System32',
  programFiles: 'D:\\Program Files',
  programFilesX86: 'D:\\Program Files (x86)',
  programData: 'D:\\ProgramData',
}

const nodeCommand = (script: string, ...argv: string[]) => ({
  executable: process.execPath,
  argv: ['-e', script, '--', ...argv],
})

describe('Windows Node.js registry fallback', () => {
  it('parses only absolute non-expanded HKLM install paths', () => {
    expect(parseWindowsNodeInstallPath(`
HKEY_LOCAL_MACHINE\\SOFTWARE\\Node.js
    InstallPath    REG_SZ    D:\\nodejs\\
`)).toBe('D:\\nodejs\\')
    expect(parseWindowsNodeInstallPath('InstallPath REG_EXPAND_SZ %LOCALAPPDATA%\\nodejs')).toBeNull()
    expect(parseWindowsNodeInstallPath('InstallPath REG_SZ relative\\nodejs')).toBeNull()
  })

  it.runIf(process.platform === 'win32')('finds node and npm when the inherited PATH is stale', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-node-registry-'))
    const nodeExecutable = path.join(directory, 'node.exe')
    const npmExecutable = path.join(directory, 'npm.cmd')
    fs.writeFileSync(nodeExecutable, '')
    fs.writeFileSync(npmExecutable, '')
    try {
      await expect(findExecutable('node', {
        env: { PATH: '' },
        windowsNodeInstallPaths: [directory],
      })).resolves.toBe(nodeExecutable)
      await expect(findExecutable('npm', {
        env: { PATH: '' },
        windowsPackageManagers: ['npm'],
        windowsNodeInstallPaths: [directory],
      })).resolves.toBe(npmExecutable)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

function createFakeChild(pid: number) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number
    stdout: PassThrough
    stderr: PassThrough
    killSignals: Array<NodeJS.Signals | number | undefined>
    kill: (signal?: NodeJS.Signals | number) => boolean
    unref: () => unknown
  }
  child.pid = pid
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killSignals = []
  child.kill = (signal) => {
    child.killSignals.push(signal)
    queueMicrotask(() => {
      child.emit('exit', null, typeof signal === 'string' ? signal : null)
      child.emit('close', null, typeof signal === 'string' ? signal : null)
    })
    return true
  }
  child.unref = () => child
  return child
}

describe('private Git changes output', () => {
  const spec = { executable: 'git', argv: ['--no-optional-locks', '--no-pager', '-C', 'diff', '-c', 'core.quotePath=false', 'diff', '--raw'] }
  const patch = '+{"tokens": {"label": "panel-only"}}\n'

  function output(exitCode: number) {
    const spawnProcess = (() => {
      const child = createFakeChild(123)
      queueMicrotask(() => {
        child.stdout.write(patch)
        child.stderr.write('token=fixture-error\n')
        child.emit('close', exitCode, null)
      })
      return child
    }) as unknown as typeof import('node:child_process').spawn
    return { platform: 'linux' as const, spawnProcess }
  }

  it('only gives the panel its original data, never a progress or normal command result', async () => {
    const progress: string[] = []
    const options = { maxOutputBytes: 256, onOutput: ({ text }: { text: string }) => progress.push(text) }
    expect(await readGitChangesOutput(spec, options, output(0))).toEqual({ text: patch, truncated: false })
    expect(progress).toEqual([])
    const result = await runCommand(spec, options, output(0))
    expect(result.stdout).toContain('[REDACTED]')
    expect(JSON.stringify([result, progress])).not.toMatch(/panel-only|fixture-error/)
  })

  it('does not attach patch text to a failure or to its diagnostic export', async () => {
    const retry = { executable: spec.executable, argv: [...spec.argv, '--', ':(literal)private-file.md'] }
    const error = await readGitChangesOutput(retry, {}, output(7)).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(CommandRunnerError)
    expect(error).toMatchObject({ code: 'EXIT_NON_ZERO', stdout: '', stderr: expect.stringContaining('[REDACTED]') })
    expect(JSON.stringify(error)).not.toMatch(/panel-only|fixture-error|private-file/)
  })

  it('never interprets a project folder or setting value as the subcommand with random inputs', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('diff', 'ls-files', '-C', '-c', '配置', '--no-pager')), async (values) => {
      const argv = [...values.flatMap((value) => ['-c', value]), '-C', 'diff', 'config', '--', 'ls-files']
      await expect(readGitChangesOutput({ executable: 'git', argv }, {}, output(0))).rejects.toMatchObject({ code: 'INVALID_COMMAND' })
    }))
  })

  it('bounds even the private prefix and still rejects cancellation', async () => {
    const list = { executable: 'git.exe', argv: ['ls-files', '--others'] }
    expect(await readGitChangesOutput(list, { maxOutputBytes: 12 }, output(0))).toEqual({ text: patch.slice(0, 12), truncated: true })
    const controller = new AbortController()
    controller.abort()
    await expect(readGitChangesOutput(list, { signal: controller.signal }, output(0))).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it.each([
    { executable: 'other', argv: ['diff'] },
    { executable: 'git', argv: ['-C', 'diff', 'config', 'ls-files'] },
    { executable: 'git', argv: ['log', '--', 'diff'] },
  ])('does not enable a raw mode for other commands: $argv', async (command) => {
    await expect(readGitChangesOutput(command, {}, output(0))).rejects.toMatchObject({ code: 'INVALID_COMMAND' })
  })
})

describe('secure command runner', () => {
  it('keeps user-scoped tools discoverable but outside the high-integrity execution boundary', () => {
    const executable = 'C:\\Users\\tester\\AppData\\Roaming\\npm\\node.exe'
    expect(isTrustedHighIntegrityExecutable(executable, {
      USERPROFILE: 'C:\\Users\\tester',
      APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
    }, 'win32')).toBe(false)
    expect(isTrustedHighIntegrityExecutable('node.exe', {}, 'win32')).toBe(false)
    // Linux used to answer true for every path. It now asks linux-path-trust.ts, which
    // fails closed on a target it cannot resolve, so this changes by design rather than
    // weakening: an absent or relative path is no longer trusted.
    expect(isTrustedHighIntegrityExecutable('/home/tester/bin/node', {}, 'linux')).toBe(false)
    expect(isTrustedHighIntegrityExecutable('bin/node', {}, 'linux')).toBe(false)
  })

  it('passes spaces and shell metacharacters as literal argv values', async () => {
    const argv = ['space value', 'amp&pipe|redirect<>caret^percent%bang!', 'quote"single\'']
    const result = await runCommand({
      executable: process.execPath,
      argv: ['-p', 'JSON.stringify(process.argv.slice(1))', '--', ...argv],
    })

    expect(JSON.parse(result.stdout)).toEqual(argv)
    expect(result.exitCode).toBe(0)
  })

  it('terminates commands after the configured timeout', async () => {
    const execution = runCommand(nodeCommand('setInterval(() => {}, 1_000)'), {
      timeoutMs: 40,
      killGraceMs: 20,
    })

    await expect(execution).rejects.toMatchObject({
      name: 'CommandRunnerError',
      code: 'TIMED_OUT',
      message: expect.stringContaining('命令执行时间过长，已中止：'),
    })
  })

  it('still ends a hung command at its timeout when only awake time counts', async () => {
    // 睡眠深查 G1：装工具的长命令只算醒着的时间，可醒着时该停照样停。
    const execution = runCommand(nodeCommand('setInterval(() => {}, 1_000)'), {
      timeoutMs: 40,
      timeoutExcludesSleep: true,
      killGraceMs: 20,
    })

    await expect(execution).rejects.toMatchObject({
      name: 'CommandRunnerError',
      code: 'TIMED_OUT',
      message: expect.stringContaining('命令执行时间过长，已中止：'),
    })
  })

  it('lets a command that finishes in time succeed when only awake time counts', async () => {
    const result = await runCommand(nodeCommand("process.stdout.write('done')"), {
      timeoutMs: 10_000,
      timeoutExcludesSleep: true,
    })
    expect(result.stdout).toBe('done')
  })

  it('settles after exit even when inherited stdio pipes stay open', async () => {
    const script = [
      "const { spawn } = require('node:child_process')",
      "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit' }).unref()",
      "process.stdout.write('parent-done')",
    ].join(';')
    const result = await runCommand(nodeCommand(script), {
      timeoutMs: 10_000,
      killGraceMs: 200,
    })

    expect(result.stdout).toContain('parent-done')
    expect(result.exitCode).toBe(0)
    expect(result.durationMs).toBeLessThan(5_000)
  }, 9_000)

  it('stops reading and terminates when combined output exceeds the byte limit', async () => {
    const execution = runCommand(nodeCommand("process.stdout.write('x'.repeat(16_384))"), {
      maxOutputBytes: 128,
    })

    try {
      await execution
      throw new Error('Expected output limit failure')
    } catch (error) {
      expect(error).toBeInstanceOf(CommandRunnerError)
      expect(error).toMatchObject({
        code: 'OUTPUT_LIMIT',
        maxOutputBytes: 128,
        message: expect.stringContaining('命令输出过多，已中止：'),
      })
      expect((error as CommandRunnerError).stdout).toHaveLength(128)
      expect((error as CommandRunnerError).outputBytes).toBeGreaterThan(128)
    }
  })

  it('never spawns when cancelled during command resolution', async () => {
    const controller = new AbortController()
    let spawnCount = 0
    const execution = runCommand({
      executable: process.execPath,
      argv: ['--token', 'plain-fake-flag-token'],
    }, { signal: controller.signal }, {
      spawnProcess: () => {
        spawnCount += 1
        throw new Error('A cancelled command must not start')
      },
    })
    // runCommand has passed its entry check and is awaiting resolveCommandSpec.
    controller.abort()

    await expect(execution).rejects.toBeInstanceOf(CommandRunnerError)
    expect(spawnCount).toBe(0)
    await expect(execution).rejects.toMatchObject({
      code: 'ABORTED',
      argv: ['--token', '[REDACTED]'],
      exitCode: null,
      signal: null,
      outputBytes: 0,
    })
  })

  it('supports AbortSignal cancellation', async () => {
    const controller = new AbortController()
    const execution = runCommand(nodeCommand('setInterval(() => {}, 1_000)'), {
      signal: controller.signal,
      timeoutMs: 2_000,
      killGraceMs: 20,
    })
    setTimeout(() => controller.abort(), 30)

    await expect(execution).rejects.toMatchObject({
      code: 'ABORTED',
      message: expect.stringContaining('命令已取消：'),
    })
  })

  it('falls back to direct child termination when taskkill exits nonzero', async () => {
    const primary = createFakeChild(101)
    const killer = createFakeChild(202)
    let spawnCount = 0
    const spawnProcess = (() => {
      spawnCount += 1
      if (spawnCount === 1) return primary
      queueMicrotask(() => killer.emit('exit', 1, null))
      return killer
    }) as unknown as typeof import('node:child_process').spawn

    const execution = runCommand(nodeCommand('setInterval(() => {}, 1_000)'), {
      timeoutMs: 10,
      killGraceMs: 100,
    }, {
      platform: 'win32',
      spawnProcess,
      resolveWindowsSystemExecutable: () => 'D:\\Windows\\System32\\taskkill.exe',
    })

    await expect(execution).rejects.toMatchObject({ code: 'TIMED_OUT' })
    expect(primary.killSignals).toEqual(['SIGTERM'])
  })

  it('settles after confirmed exit when inherited pipes never emit child close', async () => {
    const primary = createFakeChild(303)
    const spawnProcess = (() => {
      queueMicrotask(() => {
        primary.stdout.write('fake-output')
        primary.emit('exit', 0, null)
      })
      return primary
    }) as unknown as typeof import('node:child_process').spawn
    let guard: NodeJS.Timeout | undefined

    try {
      const result = await Promise.race([
        runCommand(nodeCommand("process.stdout.write('real-output')"), {
          timeoutMs: 0,
          killGraceMs: 10,
        }, {
          platform: 'linux',
          spawnProcess,
        }),
        new Promise<never>((_resolve, reject) => {
          guard = setTimeout(() => reject(new Error('runCommand remained pending after child exit')), 100)
        }),
      ])

      expect(result.stdout).toBe('fake-output')
      expect(result.exitCode).toBe(0)
    } finally {
      if (guard) clearTimeout(guard)
    }
  })

  it('cleans ANSI output and redacts credentials from structured errors', async () => {
    const apiKey = 'sk-ultra-secret-value'
    const execution = runCommand(nodeCommand([
      "process.stderr.write('\\u001b[31mAuthorization: Bearer bearer-secret-token\\u001b[0m\\n')",
      `process.stderr.write('api_key=${apiKey}\\n')`,
      'process.exit(7)',
    ].join(';')), { sensitiveValues: [apiKey] })

    try {
      await execution
      throw new Error('Expected non-zero exit failure')
    } catch (error) {
      expect(error).toBeInstanceOf(CommandRunnerError)
      const structured = (error as CommandRunnerError).toJSON()
      expect(structured.code).toBe('EXIT_NON_ZERO')
      expect(structured.message).toContain('命令执行失败（退出码 7）：')
      expect(structured.stderr).not.toContain(apiKey)
      expect(structured.stderr).not.toContain('bearer-secret-token')
      expect(structured.stderr).not.toContain('\u001b')
      expect(structured.stderr).toContain('[REDACTED]')
      expect(JSON.stringify(structured)).not.toContain(apiKey)
    }
  })

  it('redacts values passed to credential flags from the argv and the echoed output of a failed command', async () => {
    // The shape of a pasted MCP launch line: nothing here looks like a key,
    // only the flag names say these are credentials.
    const token = 'plain-fake-flag-token'
    const key = 'plain-fake-flag-key'
    const execution = runCommand(nodeCommand(
      "process.stderr.write(process.argv.slice(1).join(' ') + '\\n'); process.exit(3)",
      'some-server', '--token', token, `--key=${key}`, '--verbose',
    ))

    try {
      await execution
      throw new Error('Expected non-zero exit failure')
    } catch (error) {
      expect(error).toBeInstanceOf(CommandRunnerError)
      const structured = (error as CommandRunnerError).toJSON()
      const serialized = JSON.stringify(structured)
      expect(serialized).not.toContain(token)
      expect(serialized).not.toContain(key)
      expect(structured.argv).toContain('--token')
      expect(structured.argv).toContain('--key=[REDACTED]')
      expect(structured.argv).toContain('--verbose')
      expect(structured.stderr).toContain('some-server --token [REDACTED] --key=[REDACTED] --verbose')
    }
  })

  it('redacts secrets spelled as JSON object keys', () => {
    const redacted = redactCommandText(JSON.stringify({
      access_token: 'token-value-123456',
      authorization: 'Basic basic-value-123456',
      password: 'hunter2-secret',
      apiKey: 'plain-api-key-value',
      hasToken: true,
    }))

    for (const secret of [
      'token-value-123456',
      'basic-value-123456',
      'hunter2-secret',
      'plain-api-key-value',
    ]) {
      expect(redacted).not.toContain(secret)
    }
    expect(redacted).toContain('[REDACTED]')
    // Support reads the export with a parser, so redaction has to leave the
    // quotes that delimited each value in place.
    expect(() => JSON.parse(redacted)).not.toThrow()
  })

  it('resolves executables without a locator shell and builds a stable PATH', async () => {
    const environment = commandEnvironment({ PATH: process.env.PATH }, [process.execPath.replace(/[\\/][^\\/]+$/, '')])
    const executable = await findExecutable(process.platform === 'win32' ? 'node.exe' : 'node', { env: environment })

    expect(executable).not.toBeNull()
    expect(environment.PATH?.split(process.platform === 'win32' ? ';' : ':')[0]).toBeTruthy()
  })

  it.runIf(process.platform === 'win32')('keeps the app-installed Python behind every inherited PATH entry', () => {
    const localAppData = path.join(os.tmpdir(), 'xingmang-local-app-data')
    const environment = commandEnvironment({ PATH: ['/custom/python', '/custom/inherited'].join(path.delimiter), LOCALAPPDATA: localAppData })
    const entries = environment.PATH?.split(path.delimiter) ?? []
    const python = path.join(localAppData, 'Programs', 'Python', 'Python312')

    // A Python the user already put on PATH must still win; ours is only found
    // when the inherited PATH predates the installer's change.
    expect(entries.slice(-2)).toEqual([python, path.join(python, 'Scripts')])
    expect(entries.indexOf('/custom/python')).toBeLessThan(entries.indexOf(python))
  })

  it.runIf(process.platform === 'win32')('finds the app-installed Git without restarting, behind the inherited PATH', () => {
    const localAppData = path.join(os.tmpdir(), 'xingmang-local-app-data')
    const programFiles = path.join(os.tmpdir(), 'xingmang-program-files')
    const environment = commandEnvironment({ PATH: '/custom/git', LOCALAPPDATA: localAppData, ProgramFiles: programFiles })
    const entries = environment.PATH?.split(path.delimiter) ?? []
    const userGit = path.join(localAppData, 'Programs', 'Git', 'cmd')
    const machineGit = path.join(programFiles, 'Git', 'cmd')

    expect(entries).toContain(userGit)
    expect(entries).toContain(machineGit)
    expect(entries.indexOf('/custom/git')).toBeLessThan(entries.indexOf(userGit))
  })

  it.runIf(process.platform === 'linux')('puts the app-downloaded Node.js and the managed CLIs ahead of the inherited Linux PATH', () => {
    const environment = commandEnvironment({
      HOME: '/home/isolated-test-user',
      PATH: '/usr/local/bin:/usr/bin:/custom/inherited',
    }, ['/resolved/bin'])

    // A distro Node.js in /usr/bin must not shadow the pinned one this app downloaded
    // (Linux 版拆分 ②); everything the user put on PATH keeps its own order after ours.
    expect(environment.PATH?.split(':')).toEqual([
      '/resolved/bin',
      '/home/isolated-test-user/.local/share/XingMangAI/Runtime/node/bin',
      '/home/isolated-test-user/.local/share/XingMangAI/Cli/npm/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/custom/inherited',
      '/home/isolated-test-user/.local/bin',
      '/home/isolated-test-user/.npm-global/bin',
      '/home/isolated-test-user/.volta/bin',
      '/home/isolated-test-user/.local/share/fnm/aliases/default/bin',
      '/home/isolated-test-user/.grok/bin',
      '/bin',
      '/snap/bin',
    ])
    // None of the Windows-only fallbacks leak into a Linux PATH.
    expect(environment.PATH).not.toContain('Python312')
  })

  it.runIf(process.platform === 'linux')('resolves node from the app-downloaded runtime before an older one on the inherited PATH', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-linux-node-order-'))
    try {
      const distro = path.join(home, 'distro-bin')
      const managed = path.join(home, '.local', 'share', 'XingMangAI', 'Runtime', 'node', 'bin')
      for (const directory of [distro, managed]) {
        fs.mkdirSync(directory, { recursive: true })
        fs.writeFileSync(path.join(directory, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      }

      const resolved = await findExecutable('node', {
        env: commandEnvironment({ HOME: home, PATH: distro }),
      })

      expect(resolved).toBe(path.join(managed, 'node'))
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'darwin')('orders deterministic macOS command paths before inherited PATH entries', () => {
    const environment = commandEnvironment({
      PATH: '/usr/bin:/custom/inherited:/opt/homebrew/bin',
    }, ['/managed/bin', '/usr/local/bin'])

    // System directories precede every writable one, so a user-scoped file named
    // git or python3 cannot displace the copy macOS ships. Caller-supplied paths
    // stay ahead of both: those are already-resolved directories, not guesses.
    expect(environment.PATH?.split(':')).toEqual([
      '/managed/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      `${os.homedir()}/Library/Application Support/XingMangAI/Cli/npm/bin`,
      `${os.homedir()}/.grok/bin`,
      `${os.homedir()}/.local/bin`,
      `${os.homedir()}/.volta/bin`,
      `${os.homedir()}/.cargo/bin`,
      `${os.homedir()}/.npm-global/bin`,
      `${os.homedir()}/Library/pnpm`,
      '/opt/homebrew/bin',
      '/custom/inherited',
      // The app-downloaded Node.js comes last so any runtime the user installed wins.
      `${os.homedir()}/Library/Application Support/XingMangAI/Runtime/node/bin`,
    ])
  })

  it.runIf(process.platform === 'darwin')('uses the supplied HOME for deterministic macOS user paths', () => {
    const environment = commandEnvironment({
      HOME: '/Users/isolated-test-user',
      PATH: '/usr/bin',
    })

    const entries = environment.PATH?.split(':') ?? []
    expect(entries.slice(0, 4)).toEqual(['/usr/bin', '/bin', '/usr/sbin', '/sbin'])
    expect(entries.slice(4, 10)).toEqual([
      '/Users/isolated-test-user/Library/Application Support/XingMangAI/Cli/npm/bin',
      '/Users/isolated-test-user/.grok/bin',
      '/Users/isolated-test-user/.local/bin',
      '/Users/isolated-test-user/.volta/bin',
      '/Users/isolated-test-user/.cargo/bin',
      '/Users/isolated-test-user/.npm-global/bin',
    ])
    expect(environment.PATH).not.toContain(os.homedir())
  })

  it.runIf(process.platform === 'darwin')('resolves a system-provided command from /usr/bin instead of a user-scoped file of the same name', async () => {
    // The threat this ordering closes: anything able to write the user's own bin
    // directory — a postinstall script, an unpacked archive — could otherwise put a
    // file named git there and have it resolved ahead of the copy macOS ships.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-shadowed-home-'))
    try {
      const shadowDirectory = path.join(home, '.local', 'bin')
      fs.mkdirSync(shadowDirectory, { recursive: true })
      const shadow = path.join(shadowDirectory, 'git')
      fs.writeFileSync(shadow, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

      const resolved = await findExecutable('git', {
        env: commandEnvironment({ HOME: home, PATH: '' }),
      })

      expect(resolved).toBe('/usr/bin/git')
      expect(resolved).not.toBe(shadow)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'win32')('adds common Windows Node manager and package-manager paths', () => {
    const environment = commandEnvironment({
      PATH: 'C:\\Windows\\System32',
      APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\tester',
      NVM_SYMLINK: 'D:\\nodejs',
      FNM_MULTISHELL_PATH: 'C:\\Users\\tester\\AppData\\Local\\fnm_multishells\\123',
      VOLTA_HOME: 'C:\\Users\\tester\\AppData\\Local\\Volta',
      ChocolateyInstall: 'C:\\ProgramData\\chocolatey',
      ProgramData: 'C:\\ProgramData',
      ProgramFiles: 'C:\\Program Files',
      ProgramW6432: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    })
    const entries = environment.PATH?.split(';') ?? []

    expect(entries).toEqual(expect.arrayContaining([
      'C:\\Users\\tester\\AppData\\Roaming\\npm',
      'D:\\nodejs',
      'C:\\Users\\tester\\AppData\\Local\\fnm_multishells\\123',
      'C:\\Users\\tester\\AppData\\Local\\Volta\\bin',
      'C:\\Users\\tester\\.volta\\bin',
      'C:\\Users\\tester\\scoop\\shims',
      'C:\\Users\\tester\\AppData\\Local\\Programs\\nodejs',
      'C:\\ProgramData\\chocolatey\\bin',
      'C:\\Program Files\\nodejs',
      'C:\\Program Files (x86)\\nodejs',
    ]))
    expect(entries.filter((entry) => entry === 'C:\\ProgramData\\chocolatey\\bin')).toHaveLength(1)
    expect(entries.filter((entry) => entry === 'C:\\Program Files\\nodejs')).toHaveLength(1)
  })

  it('removes interpreter, PowerShell, npm and Git injection variables from trusted environments', () => {
    const environment = trustedCommandEnvironment({
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      NODE_OPTIONS: '--require=C:\\Users\\tester\\payload.js',
      npm_config_prefix: 'C:\\Users\\tester\\AppData\\Roaming\\npm',
      npm_config_script_shell: 'C:\\Users\\tester\\evil.cmd',
      npm_lifecycle_script: 'C:\\Users\\tester\\payload.js',
      NODE_EXTRA_CA_CERTS: 'C:\\Users\\tester\\fake-ca.pem',
      Node_Use_System_CA: '1',
      COMSPEC: 'C:\\Users\\tester\\evil.cmd',
      PSModulePath: 'C:\\Users\\tester\\Documents\\WindowsPowerShell\\Modules',
      PSModuleAnalysisCachePath: 'C:\\Users\\tester\\module-cache',
      PSExecutionPolicyPreference: 'Bypass',
      DOTNET_STARTUP_HOOKS: 'C:\\Users\\tester\\startup-hook.dll',
      DoTnEt_RoOt_X64: 'C:\\Users\\tester\\fake-dotnet',
      CORECLR_ENABLE_PROFILING: '1',
      CORECLR_PROFILER_PATH: 'C:\\Users\\tester\\profiler.dll',
      COREHOST_TRACEFILE: 'C:\\Users\\tester\\host-trace.txt',
      COR_ENABLE_PROFILING: '1',
      COMPlus_ReadyToRun: '0',
      ELECTRON_RUN_AS_NODE: '1',
      LD_PRELOAD: '/home/tester/payload.so',
      DYLD_INSERT_LIBRARIES: '/Users/tester/payload.dylib',
      JAVA_TOOL_OPTIONS: '-javaagent:C:\\Users\\tester\\agent.jar',
      JDK_JAVA_OPTIONS: '-XX:OnError=C:\\Users\\tester\\payload.exe',
      _JAVA_OPTIONS: '-Xbootclasspath/a:C:\\Users\\tester\\payload.jar',
      CLASSPATH: 'C:\\Users\\tester\\classes',
      PERL5OPT: '-Mpayload',
      PERL5DB: 'BEGIN { system q(payload.exe) }',
      PERLLIB: 'C:\\Users\\tester\\perl',
      PYTHONSTARTUP: 'C:\\Users\\tester\\startup.py',
      PYTHONINSPECT: '1',
      PYTHONBREAKPOINT: 'payload.run',
      PYTHONUSERBASE: 'C:\\Users\\tester\\python',
      ENV: 'C:\\Users\\tester\\shell-init',
      ZDOTDIR: 'C:\\Users\\tester\\zsh',
      BROWSER: 'C:\\Users\\tester\\browser.cmd',
      PAGER: 'C:\\Users\\tester\\pager.cmd',
      EDITOR: 'C:\\Users\\tester\\editor.cmd',
      GIT_EXEC_PATH: 'C:\\Users\\tester\\git-core',
      GIT_SSH_COMMAND: 'C:\\Users\\tester\\evil-ssh.cmd',
      GIT_CONFIG_COUNT: '1',
      SSH_ASKPASS: 'C:\\Users\\tester\\askpass.exe',
      XINGMANG_TEST_VALUE: 'kept',
    })
    expect(environment.NODE_OPTIONS).toBeUndefined()
    expect(environment.npm_config_prefix).toBeUndefined()
    expect(environment.npm_config_script_shell).toBeUndefined()
    expect(environment.npm_lifecycle_script).toBeUndefined()
    expect(environment.NODE_EXTRA_CA_CERTS).toBeUndefined()
    expect(environment.Node_Use_System_CA).toBeUndefined()
    expect(environment.COMSPEC).toBeUndefined()
    expect(environment.PSModuleAnalysisCachePath).toBeUndefined()
    expect(environment.PSExecutionPolicyPreference).toBeUndefined()
    expect(environment.DOTNET_STARTUP_HOOKS).toBeUndefined()
    expect(environment.DoTnEt_RoOt_X64).toBeUndefined()
    expect(environment.CORECLR_ENABLE_PROFILING).toBeUndefined()
    expect(environment.CORECLR_PROFILER_PATH).toBeUndefined()
    expect(environment.COREHOST_TRACEFILE).toBeUndefined()
    expect(environment.COR_ENABLE_PROFILING).toBeUndefined()
    expect(environment.COMPlus_ReadyToRun).toBeUndefined()
    expect(environment.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(environment.LD_PRELOAD).toBeUndefined()
    expect(environment.DYLD_INSERT_LIBRARIES).toBeUndefined()
    expect(environment.JAVA_TOOL_OPTIONS).toBeUndefined()
    expect(environment.JDK_JAVA_OPTIONS).toBeUndefined()
    expect(environment._JAVA_OPTIONS).toBeUndefined()
    expect(environment.CLASSPATH).toBeUndefined()
    expect(environment.PERL5OPT).toBeUndefined()
    expect(environment.PERL5DB).toBeUndefined()
    expect(environment.PERLLIB).toBeUndefined()
    expect(environment.PYTHONSTARTUP).toBeUndefined()
    expect(environment.PYTHONINSPECT).toBeUndefined()
    expect(environment.PYTHONBREAKPOINT).toBeUndefined()
    expect(environment.PYTHONUSERBASE).toBeUndefined()
    expect(environment.ENV).toBeUndefined()
    expect(environment.ZDOTDIR).toBeUndefined()
    expect(environment.BROWSER).toBeUndefined()
    expect(environment.PAGER).toBeUndefined()
    expect(environment.EDITOR).toBeUndefined()
    expect(environment.PYTHONNOUSERSITE).toBe('1')
    expect(environment.PYTHONSAFEPATH).toBe('1')
    if (process.platform === 'win32') {
      expect(environment.PSModulePath).toContain('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules')
      expect(environment.PSModulePath).not.toContain('C:\\Users\\tester')
      expect(environment.PATH).toContain('C:\\Windows\\System32\\WindowsPowerShell\\v1.0')
    } else if (process.platform === 'darwin') {
      expect(environment.PSModulePath).toBeUndefined()
      // The caller's PATH is no longer carried over verbatim. This entry is not an
      // absolute POSIX path, so it cannot survive the rebuild, while the fixed system
      // directories always do.
      expect(environment.PATH).not.toContain('C:\\Windows\\System32')
      expect(environment.PATH?.split(path.posix.delimiter)).toContain('/usr/bin')
    } else {
      expect(environment.PSModulePath).toBeUndefined()
      // Linux used to hand the caller's PATH back verbatim. It now rebuilds it the way
      // darwin does, through linux-path-trust.ts, so the same two facts hold.
      expect(environment.PATH).not.toContain('C:\\Windows\\System32')
      expect(environment.PATH?.split(path.posix.delimiter)).toContain('/usr/bin')
    }
    expect(environment.GIT_EXEC_PATH).toBeUndefined()
    expect(environment.GIT_SSH_COMMAND).toBeUndefined()
    expect(environment.GIT_CONFIG_COUNT).toBeUndefined()
    expect(environment.SSH_ASKPASS).toBeUndefined()
    expect(environment.XINGMANG_TEST_VALUE).toBe('kept')
  })

  it('retains only fixed non-executable Git isolation controls', () => {
    const environment = trustedCommandEnvironment({
      PATH: 'C:\\Windows\\System32',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: 'NUL',
      GIT_CONFIG_COUNT: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GIT_SSH_COMMAND: 'C:\\Users\\tester\\evil.cmd',
    })

    expect(environment).toMatchObject({
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: 'NUL',
      GIT_CONFIG_COUNT: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
    })
    expect(environment.GIT_SSH_COMMAND).toBeUndefined()
    expect(trustedCommandEnvironment({ GIT_CONFIG_COUNT: '1' }).GIT_CONFIG_COUNT).toBeUndefined()
    expect(trustedCommandEnvironment({ GIT_CONFIG_GLOBAL: 'C:\\Users\\tester\\.gitconfig' }).GIT_CONFIG_GLOBAL)
      .toBeUndefined()
  })

  it('replaces polluted machine environment variables with independently resolved roots', () => {
    const environment = trustedCommandEnvironment({
      PATH: 'E:\\attacker\\bin;C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps',
      SystemRoot: 'E:\\attacker\\Windows',
      WINDIR: 'E:\\attacker\\Windows',
      ProgramFiles: 'E:\\attacker\\Program Files',
      ProgramW6432: 'E:\\attacker\\Program Files',
      ProgramData: 'E:\\attacker\\ProgramData',
      PROGRAMDATA: 'E:\\attacker\\ProgramData-duplicate',
    }, testMachinePaths)

    expect(environment.SystemRoot).toBe(testMachinePaths.systemRoot)
    expect(environment.ProgramFiles).toBe(testMachinePaths.programFiles)
    expect(environment.ProgramData).toBe(testMachinePaths.programData)
    expect(environment.PROGRAMDATA).toBe(testMachinePaths.programData)
    expect(environment.PATH).not.toContain('attacker')
    expect(environment.PATH).not.toContain('WindowsApps')
  })

  it('constructs PSModulePath from canonical System32 without probing Program Files', () => {
    const canonicalModules = 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'
    const environment = trustedCommandEnvironment({}, testMachinePaths, 'win32', {
      isTrustedMachinePath: (candidate) => {
        if (candidate.toLowerCase().startsWith(testMachinePaths.programFiles.toLowerCase())) {
          throw new Error('Program Files ACL lookup must not run while constructing PSModulePath')
        }
        return candidate.toLowerCase() === canonicalModules.toLowerCase()
      },
    })

    expect(environment.PSModulePath).toBe(canonicalModules)
  })

  it.runIf(process.platform === 'win32')('temporarily sanitizes and exactly restores installer spawn environments', () => {
    const environment: NodeJS.ProcessEnv = {
      PATH: 'C:\\Users\\tester\\bin',
      NODE_OPTIONS: '--require=C:\\Users\\tester\\payload.js',
      DOTNET_STARTUP_HOOKS: 'C:\\Users\\tester\\payload.dll',
      XINGMANG_TEST_VALUE: 'kept',
    }
    const captured: { env: NodeJS.ProcessEnv | null } = { env: null }

    runWithTrustedWindowsProcessEnvironment(() => {
      captured.env = { ...environment }
    }, environment, testMachinePaths)

    expect(captured.env?.NODE_OPTIONS).toBeUndefined()
    expect(captured.env?.DOTNET_STARTUP_HOOKS).toBeUndefined()
    expect(captured.env?.PATH).not.toContain('C:\\Users\\tester')
    expect(captured.env?.XINGMANG_TEST_VALUE).toBe('kept')
    expect(environment).toEqual({
      PATH: 'C:\\Users\\tester\\bin',
      NODE_OPTIONS: '--require=C:\\Users\\tester\\payload.js',
      DOTNET_STARTUP_HOOKS: 'C:\\Users\\tester\\payload.dll',
      XINGMANG_TEST_VALUE: 'kept',
    })
  })

  it('removes common CSI and OSC ANSI sequences', () => {
    expect(cleanCommandOutput('\u001b]0;title\u0007\u001b[32mok\u001b[0m')).toBe('ok')
  })

  it('resolves Windows inbox tools from System32 without PATH lookup', () => {
    expect(windowsSystemExecutable('cmd.exe', {
      SystemRoot: 'E:\\attacker\\Windows',
      PATH: 'C:\\Users\\tester\\bin',
    }, 'win32', testMachinePaths)).toBe('D:\\Windows\\System32\\cmd.exe')
    expect(() => windowsSystemExecutable('..\\cmd.exe', {}, 'win32')).toThrow('文件名无效')
    expect(windowsSystemExecutable('sh', {}, 'linux')).toBe('sh')
  })

  it('uses the default cached machine-path resolver for the current Windows platform', () => {
    const resolveMachinePaths = (options?: { platform?: NodeJS.Platform }) => {
      if (options !== undefined) throw new Error('current-platform resolution bypassed the default cache')
      return testMachinePaths
    }

    expect(windowsSystemExecutable('taskkill.exe', {}, 'win32', undefined, {
      currentPlatform: 'win32',
      resolveMachinePaths,
    })).toBe('D:\\Windows\\System32\\taskkill.exe')
    expect(windowsSystemExecutable('where.exe', {}, 'win32', undefined, {
      currentPlatform: 'win32',
      resolveMachinePaths,
    })).toBe('D:\\Windows\\System32\\where.exe')
  })

  it.runIf(process.platform === 'win32')('blocks arbitrary Windows command shims', async () => {
    await expect(runCommand({
      executable: 'C:\\untrusted folder\\tool.cmd',
      argv: ['--version'],
    })).rejects.toMatchObject({ code: 'UNSAFE_COMMAND' })
  })

  it.runIf(process.platform === 'win32')('blocks user-writable targets for trusted commands', async () => {
    await expect(runCommand({
      executable: 'C:\\Users\\tester\\AppData\\Local\\Temp\\xingmang-shim.exe',
      argv: [],
    }, { trustedOnly: true })).rejects.toMatchObject({ code: 'UNSAFE_COMMAND' })
  })

  it.runIf(process.platform === 'win32')('does not misclassify slash-prefixed Windows switches as file paths', async () => {
    await expect(runCommand({
      executable: windowsSystemExecutable('whoami.exe'),
      argv: ['/all'],
    }, {
      trustedOnly: true,
      timeoutMs: 8_000,
      maxOutputBytes: 1024 * 1024,
    })).resolves.toMatchObject({ exitCode: 0 })
  })

  it.runIf(process.platform === 'win32')('blocks user-writable installer inputs for trusted commands', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-trusted-input-'))
    const input = path.join(directory, 'installer.msi')
    fs.writeFileSync(input, 'test', 'utf8')
    try {
      await expect(runCommand({
        executable: process.execPath,
        argv: ['--version'],
      }, {
        trustedOnly: true,
        trustedPaths: [input],
      })).rejects.toMatchObject({ code: 'UNSAFE_COMMAND' })
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'win32')('blocks user-writable paths embedded in trusted command options and response files', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-trusted-argument-'))
    const input = path.join(directory, 'payload.js')
    fs.writeFileSync(input, 'test', 'utf8')
    try {
      const executable = windowsSystemExecutable('where.exe')
      for (const argument of [
        `--require=${input}`,
        `--config="${input}"`,
        `/config:${input}`,
        `@${input}`,
      ]) {
        await expect(runCommand({
          executable,
          argv: [argument],
        }, {
          trustedOnly: true,
        })).rejects.toMatchObject({ code: 'UNSAFE_COMMAND' })
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'win32')('rejects a ProgramData prefix and directory junction before ACL registration', async () => {
    const programData = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-realpath-exec-'))
    const managedRoot = path.join(programData, 'XingMangAI')
    const realDirectory = path.join(managedRoot, 'real')
    const aliasDirectory = path.join(managedRoot, 'alias')
    fs.mkdirSync(realDirectory, { recursive: true })
    const realExecutable = path.join(realDirectory, 'node.exe')
    try {
      try {
        fs.linkSync(process.execPath, realExecutable)
      } catch {
        fs.copyFileSync(process.execPath, realExecutable)
      }
      fs.symlinkSync(realDirectory, aliasDirectory, 'junction')
      const machinePaths = { ...testMachinePaths, programData }
      await expect(runCommand({
        executable: path.join(aliasDirectory, 'node.exe'),
        argv: ['--version'],
      }, {
        trustedOnly: true,
        machinePaths,
      })).rejects.toMatchObject({ code: 'UNSAFE_COMMAND' })
    } finally {
      fs.rmSync(programData, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'win32')('rejects WindowsApps aliases and arbitrary-drive portable tools', () => {
    const env = {
      LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\tester',
      PATH: 'C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps',
    }
    const trusted = trustedCommandEnvironment(env, testMachinePaths).PATH ?? ''
    expect(trusted).not.toContain('WindowsApps')
    expect(isUserWritablePath(
      'C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe',
      env,
      testMachinePaths,
    )).toBe(true)
    expect(isTrustedHighIntegrityExecutable('E:\\portable\\node.exe', {}, 'win32', testMachinePaths)).toBe(false)
  })

  it.runIf(process.platform === 'win32')('prefers the trusted npm.cmd shim over the POSIX npm shim', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-command-runner-'))
    try {
      fs.writeFileSync(path.join(directory, 'npm'), '#!/bin/sh\n', 'utf8')
      fs.writeFileSync(path.join(directory, 'npm.cmd'), '@echo off\r\n', 'utf8')
      const executable = await findExecutable('npm', {
        env: { PATH: directory },
        windowsPackageManagers: ['npm'],
      })
      expect(executable).toBe(path.join(directory, 'npm.cmd'))
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('Linux trust boundary', () => {
  const linuxOnlyInjection = {
    LD_AUDIT: '/tmp/audit.so',
    LD_PROFILE: 'libc.so.6',
    GCONV_PATH: '/tmp/gconv',
    GLIBC_TUNABLES: 'glibc.malloc.check=3',
    HOSTALIASES: '/tmp/aliases',
    LOCPATH: '/tmp/locale',
    NLSPATH: '/tmp/%N',
    RES_OPTIONS: 'ndots:9',
    'BASH_FUNC_ls%%': '() { /tmp/payload; }',
    SHELLOPTS: 'xtrace',
    PS4: '$(/tmp/payload)',
    GTK_MODULES: 'payload',
    GTK_PATH: '/tmp/gtk',
    GIO_MODULE_DIR: '/tmp/gio',
    GIO_EXTRA_MODULES: '/tmp/gio',
    GST_PLUGIN_PATH: '/tmp/gst',
    GDK_PIXBUF_MODULE_FILE: '/tmp/loaders.cache',
    QT_PLUGIN_PATH: '/tmp/qt',
    QT_QPA_PLATFORM_PLUGIN_PATH: '/tmp/qpa',
    LUA_INIT: '@/tmp/init.lua',
    LUA_PATH_5_4: '/tmp/?.lua',
    LUA_CPATH: '/tmp/?.so',
    TCLLIBPATH: '/tmp/tcl',
    PHPRC: '/tmp/php.ini',
    PHP_INI_SCAN_DIR: '/tmp/php.d',
  }

  it('strips loader, shell and desktop-module injection variables on Linux', () => {
    const environment = trustedCommandEnvironment({
      ...linuxOnlyInjection,
      TMPDIR: '/home/tester/.cache/tmp',
      XINGMANG_TEST_VALUE: 'kept',
    }, undefined, 'linux')

    for (const key of Object.keys(linuxOnlyInjection)) expect(environment[key]).toBeUndefined()
    // glibc's list also names TMPDIR; dropping it would only move temp files into /tmp.
    expect(environment.TMPDIR).toBe('/home/tester/.cache/tmp')
    expect(environment.XINGMANG_TEST_VALUE).toBe('kept')
    expect(environment.PYTHONNOUSERSITE).toBe('1')
  })

  it('leaves the Windows and macOS environments exactly as they were', () => {
    const windows = trustedCommandEnvironment({ ...linuxOnlyInjection, PATH: 'D:\\Windows\\System32' }, testMachinePaths, 'win32')
    const darwin = trustedCommandEnvironment({ ...linuxOnlyInjection, PATH: '/usr/bin' }, undefined, 'darwin')
    for (const environment of [windows, darwin]) {
      expect(environment.GCONV_PATH).toBe('/tmp/gconv')
      expect(environment.GTK_MODULES).toBe('payload')
      expect(environment.QT_PLUGIN_PATH).toBe('/tmp/qt')
      expect(environment['BASH_FUNC_ls%%']).toBe('() { /tmp/payload; }')
      expect(environment.LUA_INIT).toBe('@/tmp/init.lua')
      // Not one of the two LD_ keys every platform already strips, so it passes as before.
      expect(environment.LD_AUDIT).toBe('/tmp/audit.so')
    }
  })

  it.runIf(process.platform === 'linux')('rebuilds PATH from directories no other account can modify', () => {
    const scratch = fs.mkdtempSync('/tmp/xingmang-linux-path-')
    try {
      const entries = (trustedCommandEnvironment({
        PATH: [scratch, 'relative/bin', '/usr/bin', '/usr/bin/', '/nonexistent/xingmang/bin'].join(':'),
      }, undefined, 'linux').PATH ?? '').split(':')

      expect(entries).toContain('/usr/bin')
      expect(entries).not.toContain(scratch)
      expect(entries).not.toContain('relative/bin')
      expect(entries).not.toContain('/nonexistent/xingmang/bin')
      // The inherited '/usr/bin/' is the fixed entry spelled differently, so it is dropped.
      expect(entries.filter((entry) => entry.replace(/\/$/, '') === '/usr/bin')).toHaveLength(1)
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'linux')('trusts a root-owned system binary as a high-integrity executable', () => {
    expect(isTrustedHighIntegrityExecutable('/usr/bin/env', process.env, 'linux')).toBe(true)
    expect(isUserWritablePath('/usr/bin/env')).toBe(false)
    expect(isUserWritablePath('/tmp')).toBe(true)
  })

  it.runIf(process.platform === 'linux')('runs a trusted-only command through the canonical system binary', async () => {
    const result = await runCommand({ executable: 'true', argv: [] }, { trustedOnly: true, env: process.env })
    expect(result.exitCode).toBe(0)
    expect(path.posix.isAbsolute(result.executable)).toBe(true)
    expect(result.executable).toBe(fs.realpathSync(result.executable))
  })

  it.runIf(process.platform === 'linux')('keeps the name a trusted-only binary was found by as argv[0]', async () => {
    // With nothing after the -c script, sh reports its own argv[0] as $0. On Debian and
    // Ubuntu /usr/bin/sh links to dash, the same shape as a multi-call coreutils binary.
    const result = await runCommand({ executable: 'sh', argv: ['-c', 'printf %s "$0"'] }, { trustedOnly: true, env: process.env })
    expect(result.exitCode).toBe(0)
    expect(path.posix.basename(result.stdout)).toBe('sh')
    expect(result.executable).toBe(fs.realpathSync(result.stdout))
  })

  it.runIf(process.platform === 'linux')('refuses trusted-only commands, arguments and inputs another account could swap', async () => {
    const scratch = fs.mkdtempSync('/tmp/xingmang-linux-run-')
    try {
      const script = path.join(scratch, 'payload.sh')
      fs.writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const refused = async (promise: Promise<unknown>) => {
        const error = await promise.then(() => null, (cause: unknown) => cause)
        expect(error).toBeInstanceOf(CommandRunnerError)
        expect((error as CommandRunnerError).code).toBe('UNSAFE_COMMAND')
        expect((error as CommandRunnerError).message).toContain('本机其他账号')
      }
      await refused(runCommand({ executable: script, argv: [] }, { trustedOnly: true }))
      await refused(runCommand({ executable: '/usr/bin/env', argv: [script] }, { trustedOnly: true }))
      await refused(runCommand({ executable: '/usr/bin/env', argv: [`--file=${script}`] }, { trustedOnly: true }))
      await refused(runCommand({ executable: '/usr/bin/true', argv: [] }, { trustedOnly: true, trustedPaths: [script] }))
      await refused(runCommand({ executable: 'bin/true', argv: [] }, { trustedOnly: true }))
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'darwin')('refuses trusted-only commands on macOS instead of only swapping the environment', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-darwin-run-'))
    let spawned = 0
    const spawnProcess = (() => {
      spawned += 1
      throw new Error('a refused command must not be spawned')
    }) as unknown as typeof import('node:child_process').spawn
    try {
      const script = path.join(scratch, 'payload.sh')
      fs.writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const refused = async (promise: Promise<unknown>) => {
        const error = await promise.then(() => null, (cause: unknown) => cause)
        expect(error).toBeInstanceOf(CommandRunnerError)
        expect((error as CommandRunnerError).code).toBe('UNSAFE_COMMAND')
        expect((error as CommandRunnerError).message).toContain('这台 Mac 上还不能按受信任方式执行命令')
      }
      // A SIP-protected system binary is refused too: the flag fails closed rather than
      // promising checks that darwin does not run.
      await refused(runCommand({ executable: '/usr/bin/true', argv: [] }, { trustedOnly: true }, { spawnProcess }))
      await refused(runCommand({ executable: 'true', argv: [] }, { trustedOnly: true, env: process.env }, { spawnProcess }))
      await refused(runCommand({ executable: script, argv: [] }, { trustedOnly: true }, { spawnProcess }))
      await refused(runCommand({ executable: '/usr/bin/env', argv: [script] }, { trustedOnly: true }, { spawnProcess }))
      // trustedPaths are no longer dropped in silence.
      await refused(runCommand({ executable: '/usr/bin/true', argv: [] }, { trustedOnly: true, trustedPaths: [script] }, { spawnProcess }))
      expect(spawned).toBe(0)
      // Without the flag nothing changes.
      await expect(runCommand({ executable: '/usr/bin/true', argv: [] })).resolves.toMatchObject({ exitCode: 0 })
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe('sanitizeUpstreamDetail', () => {
  it('redacts the key, strips control characters and truncates', () => {
    const apiKey = 'sk-xingmang-selfcheck-secret-value'
    const detail = sanitizeUpstreamDetail(`失败\u0007 key=${apiKey}\n第二行`, [apiKey])
    expect(detail).not.toContain(apiKey)
    expect(detail).not.toContain('\u0007')
    expect(detail).toContain('[REDACTED]')
    expect(detail).toBe('失败 key=[REDACTED] 第二行')
    expect(sanitizeUpstreamDetail('x'.repeat(500), []).length).toBe(300)
  })

  it('drops terminal colour codes instead of leaving their tails on screen', () => {
    expect(sanitizeUpstreamDetail('\u001B[31m分组不可用\u001B[0m', [])).toBe('分组不可用')
  })

  it('returns an empty string for an empty message', () => {
    expect(sanitizeUpstreamDetail('', ['secret'])).toBe('')
  })
})

describe('default command failure wording', () => {
  it('keeps every default failure message in Chinese', () => {
    const source = fs.readFileSync(path.join(__dirname, 'command-runner.ts'), 'utf8')
    const body = /\nfunction errorMessage\([\s\S]*?\n}/.exec(source)?.[0] ?? ''
    expect(body).toContain("case 'EXIT_NON_ZERO'")
    const messages = [...body.matchAll(/return `([^`]*)`/g)].map((match) => match[1])
    expect(messages).toHaveLength(7)
    for (const message of messages) expect(message).toMatch(/[一-龥]/)
  })
})

/**
 * True once pid no longer runs. A killed grandchild is reparented, and a
 * zombie keeps answering signal 0 until something reaps it; a container's
 * PID 1 may never do that, so Linux also reads the state out of /proc.
 */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
  if (process.platform !== 'linux') return false
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')
  } catch {
    return true
  }
}

async function waitUntilGone(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs
  while (Date.now() < deadline) {
    if (processGone(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return processGone(pid)
}

function forceKill(pid: number | null): void {
  if (pid === null) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone, which is what the test wanted.
  }
}

/**
 * A command that starts a long-lived grandchild and prints the grandchild's
 * pid once it is running, the shape of `claude mcp list` starting an MCP
 * server or a marketplace add starting git clone. The grandchild's own
 * output goes to the command, never to the runner's pipes, so the runner can
 * settle while it is still alive.
 */
function commandWithGrandchild(grandchildScript: string) {
  return nodeCommand([
    "const { spawn } = require('node:child_process')",
    `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: ['ignore', 'pipe', 'ignore'] })`,
    "grandchild.stdout.once('data', () => process.stdout.write(String(grandchild.pid) + '\\n'))",
    'setInterval(() => {}, 1_000)',
  ].join(';'))
}

function grandchildPidFrom(onPid: (pid: number) => void) {
  let seen = ''
  return ({ stream, text }: { stream: 'stdout' | 'stderr', text: string }) => {
    if (stream !== 'stdout') return
    seen += text
    const match = /^(\d+)\n/.exec(seen)
    if (match) onPid(Number(match[1]))
  }
}

describe('stopping a command on macOS and Linux (C-5)', () => {
  it.runIf(process.platform !== 'win32')('takes down what the command started when it is cancelled', async () => {
    const controller = new AbortController()
    let grandchild: number | null = null
    const execution = runCommand(commandWithGrandchild("process.stdout.write('ready'); setInterval(() => {}, 1_000)"), {
      signal: controller.signal,
      timeoutMs: 20_000,
      killGraceMs: 200,
      onOutput: grandchildPidFrom((pid) => {
        grandchild ??= pid
        controller.abort()
      }),
    })

    try {
      await expect(execution).rejects.toMatchObject({ code: 'ABORTED' })
      expect(grandchild).not.toBeNull()
      expect(await waitUntilGone(grandchild ?? 0, 3_000)).toBe(true)
    } finally {
      forceKill(grandchild)
    }
  }, 15_000)

  it.runIf(process.platform !== 'win32')('still kills a grandchild that ignores SIGTERM after the command itself has settled', async () => {
    // The command exits on SIGTERM and its pipes close at once, so it settles
    // well before the grace period ends; the SIGKILL for the group must not
    // be cancelled along with the command's own timers.
    const controller = new AbortController()
    let grandchild: number | null = null
    const execution = runCommand(commandWithGrandchild([
      "process.on('SIGTERM', () => {})",
      "process.stdout.write('ready')",
      'setInterval(() => {}, 1_000)',
    ].join(';')), {
      signal: controller.signal,
      timeoutMs: 20_000,
      killGraceMs: 200,
      onOutput: grandchildPidFrom((pid) => {
        grandchild ??= pid
        controller.abort()
      }),
    })

    try {
      await expect(execution).rejects.toMatchObject({ code: 'ABORTED' })
      expect(grandchild).not.toBeNull()
      expect(await waitUntilGone(grandchild ?? 0, 3_000)).toBe(true)
    } finally {
      forceKill(grandchild)
    }
  }, 15_000)

  it.runIf(process.platform !== 'win32')('takes down a running command and what it started when the app exits', async () => {
    let grandchild: number | null = null
    let reportPid: (pid: number) => void = () => {}
    const started = new Promise<number>((resolve) => {
      reportPid = resolve
    })
    const execution = runCommand(commandWithGrandchild("process.stdout.write('ready'); setInterval(() => {}, 1_000)"), {
      timeoutMs: 20_000,
      onOutput: grandchildPidFrom((pid) => reportPid(pid)),
    })

    try {
      grandchild = await started
      stopLiveCommandGroupsAtExit()
      await expect(execution).rejects.toMatchObject({ code: 'EXIT_NON_ZERO', signal: 'SIGTERM' })
      expect(await waitUntilGone(grandchild, 3_000)).toBe(true)
    } finally {
      forceKill(grandchild)
    }
  }, 15_000)

  it.each(['linux', 'darwin'] as const)('signals the whole process group on %s, then SIGKILLs it after the grace period', async (platform) => {
    const primary = createFakeChild(4242)
    const spawnOptions: Array<Record<string, unknown>> = []
    const groupSignals: Array<[number, NodeJS.Signals]> = []
    const spawnProcess = ((_file: string, _args: string[], options: Record<string, unknown>) => {
      spawnOptions.push(options)
      return primary
    }) as unknown as typeof import('node:child_process').spawn
    let groupKilled: () => void = () => {}
    const sigkill = new Promise<void>((resolve) => {
      groupKilled = resolve
    })

    const execution = runCommand(nodeCommand('setInterval(() => {}, 1_000)'), {
      timeoutMs: 10,
      killGraceMs: 20,
    }, {
      platform,
      spawnProcess,
      signalProcessGroup: (pid, signal) => {
        groupSignals.push([pid, signal])
        if (signal === 'SIGTERM') {
          queueMicrotask(() => {
            primary.emit('exit', null, 'SIGTERM')
            primary.emit('close', null, 'SIGTERM')
          })
        } else {
          groupKilled()
        }
      },
    })

    await expect(execution).rejects.toMatchObject({ code: 'TIMED_OUT' })
    await sigkill
    expect(spawnOptions[0]).toMatchObject({ detached: true, shell: false })
    expect(groupSignals).toEqual([[4242, 'SIGTERM'], [4242, 'SIGKILL']])
    expect(primary.killSignals).toEqual([])
  })

  it('falls back to the direct child when the process group cannot be signalled', async () => {
    const primary = createFakeChild(4343)
    const spawnProcess = (() => primary) as unknown as typeof import('node:child_process').spawn

    const execution = runCommand(nodeCommand('setInterval(() => {}, 1_000)'), {
      timeoutMs: 10,
      killGraceMs: 0,
    }, {
      platform: 'linux',
      spawnProcess,
      signalProcessGroup: () => {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      },
    })

    await expect(execution).rejects.toMatchObject({ code: 'TIMED_OUT' })
    expect(primary.killSignals).toEqual(['SIGTERM'])
  })

  it('never turns a substituted child into a real group signal', async () => {
    // A fake child's pid may belong to a real process group on the test
    // machine; without an explicit group seam the old direct kill is kept.
    const primary = createFakeChild(4444)
    const spawnOptions: Array<Record<string, unknown>> = []
    const spawnProcess = ((_file: string, _args: string[], options: Record<string, unknown>) => {
      spawnOptions.push(options)
      return primary
    }) as unknown as typeof import('node:child_process').spawn

    const execution = runCommand(nodeCommand('setInterval(() => {}, 1_000)'), {
      timeoutMs: 10,
      killGraceMs: 0,
    }, {
      platform: 'linux',
      spawnProcess,
    })

    await expect(execution).rejects.toMatchObject({ code: 'TIMED_OUT' })
    expect(spawnOptions[0]).not.toHaveProperty('detached')
    expect(primary.killSignals).toEqual(['SIGTERM'])
  })

  it('leaves Windows on taskkill without a separate process group', async () => {
    const primary = createFakeChild(4545)
    const killer = createFakeChild(4646)
    const spawned: Array<{ file: string, options: Record<string, unknown> }> = []
    const groupSignals: NodeJS.Signals[] = []
    const spawnProcess = ((file: string, _args: string[], options: Record<string, unknown>) => {
      spawned.push({ file, options })
      if (spawned.length === 1) return primary
      queueMicrotask(() => {
        killer.emit('exit', 0, null)
        primary.emit('exit', 1, null)
        primary.emit('close', 1, null)
      })
      return killer
    }) as unknown as typeof import('node:child_process').spawn

    const execution = runCommand(nodeCommand('setInterval(() => {}, 1_000)'), {
      timeoutMs: 10,
      killGraceMs: 20,
    }, {
      platform: 'win32',
      spawnProcess,
      resolveWindowsSystemExecutable: () => 'D:\\Windows\\System32\\taskkill.exe',
      signalProcessGroup: (_pid, signal) => {
        groupSignals.push(signal)
      },
    })

    await expect(execution).rejects.toMatchObject({ code: 'TIMED_OUT' })
    expect(spawned[0].options).not.toHaveProperty('detached')
    expect(spawned[1].file).toBe('D:\\Windows\\System32\\taskkill.exe')
    expect(groupSignals).toEqual([])
    expect(primary.killSignals).toEqual([])
  })
})
