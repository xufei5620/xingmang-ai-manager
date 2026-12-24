import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as bounded from '../../../../electron/bounded-file'
import * as files from '../../../../electron/safe-local-data'
import { readWindowsLivePath } from '../../../../electron/windows-live-path'
import { resolveWindowsSystemRoot } from '../../../../electron/windows-system-root'
import { detectLocalPrograms } from './local-programs'

vi.mock('../../../../electron/windows-live-path', () => ({ readWindowsLivePath: vi.fn() }))
vi.mock('../../../../electron/windows-system-root', () => ({ resolveWindowsSystemRoot: vi.fn() }))

const codexShim = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start',
  'SETLOCAL', 'CALL :find_dp0', '', 'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
].join('\r\n')

async function write(file: string, data: string | Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

async function executable(file: string) {
  const header = Buffer.alloc(512)
  header.write('MZ')
  header.writeUInt32LE(128, 0x3c)
  header.write('PE\0\0', 128)
  header.writeUInt16LE(0x8664, 132)
  await write(file, header)
}

async function npmCodex(prefix: string, version = '0.179.0') {
  const root = path.join(prefix, 'node_modules', '@openai', 'codex')
  await write(path.join(prefix, 'codex.cmd'), codexShim)
  await write(path.join(root, 'package.json'), JSON.stringify({
    name: '@openai/codex', version, bin: { codex: './bin/codex.js' },
  }))
  await write(path.join(root, 'bin', 'codex.js'), 'throw Error("must never execute")')
  return root
}

describe.runIf(process.platform === 'win32')('read-only Windows CLI discovery', () => {
  let root: string
  let home: string
  let prefix: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-local-programs-'))
    home = path.join(root, 'profile')
    prefix = path.join(root, 'custom npm')
    vi.mocked(resolveWindowsSystemRoot).mockReturnValue(path.join(root, 'Windows'))
    vi.mocked(readWindowsLivePath).mockResolvedValue(prefix)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.resetAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  it('reads a custom npm prefix in persisted PATH order without changing the environment', async () => {
    const before = process.env.PATH
    await npmCodex(prefix)
    await npmCodex(path.join(home, 'AppData', 'Roaming', 'npm'), '0.125.1')
    vi.mocked(readWindowsLivePath).mockResolvedValue('"' + prefix + '";' + prefix.toUpperCase())
    expect(await detectLocalPrograms(home)).toEqual({ codex: { version: '0.179.0' } })
    expect(readWindowsLivePath).toHaveBeenCalledWith(path.join(root, 'Windows', 'System32'), expect.objectContaining({
      USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    }))
    expect(process.env.PATH).toBe(before)
  })

  it('supplements missing registry data from native user folders and the default npm prefix', async () => {
    vi.mocked(readWindowsLivePath).mockRejectedValue(new Error('registry unavailable'))
    await executable(path.join(home, '.local', 'bin', 'claude.exe'))
    await executable(path.join(home, '.grok', 'bin', 'grok.exe'))
    await write(path.join(home, '.grok', 'version.json'), '{"stable_version":"1.3.0"}')
    await executable(path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'))
    await npmCodex(path.join(home, 'AppData', 'Roaming', 'npm'))
    expect(await detectLocalPrograms(home)).toEqual({
      claude: {}, codex: { version: '0.179.0' }, grok: { version: '1.3.0' }, antigravity: {},
    })
  })

  it('recognizes older node launchers and npm packages pointing to a native entry', async () => {
    const claude = path.join(prefix, 'node_modules', '@anthropic-ai', 'claude-code')
    await write(path.join(prefix, 'claude.cmd'), [
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe" "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
      ') ELSE (', '  @SETLOCAL', '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      '  node  "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*', ')',
    ].join('\r\n'))
    await write(path.join(claude, 'package.json'), '{"name":"@anthropic-ai/claude-code","bin":"cli.js","version":"2.1.5"}')
    await write(path.join(claude, 'cli.js'), 'throw Error("must never execute")')
    const grok = path.join(prefix, 'node_modules', '@xai-official', 'grok')
    await write(path.join(prefix, 'grok.cmd'), '@"%~dp0\\node_modules\\@xai-official\\grok\\bin\\grok.exe" %*')
    await write(path.join(grok, 'package.json'), '{"name":"@xai-official/grok","bin":{"grok":"bin/grok.exe"},"version":"latest"}')
    await executable(path.join(grok, 'bin', 'grok.exe'))
    expect(await detectLocalPrograms(home)).toEqual({ claude: { version: '2.1.5' }, grok: {} })
  })

  it('keeps native installations when version metadata is invalid and rejects a text file named .exe', async () => {
    await executable(path.join(prefix, 'grok.exe'))
    await write(path.join(prefix, 'version.json'), '{"version":"latest"}')
    await write(path.join(prefix, 'claude.exe'), 'not a program')
    expect(await detectLocalPrograms(home)).toEqual({ grok: {} })
  })

  it('ignores runtimes, app resources, WindowsApps aliases and traversing paths', async () => {
    const runtime = path.join(root, 'AGENT-RUNTIMES', 'codex', 'v1')
    const resources = path.join(root, 'Codex', 'app', 'resources', 'codex-cli', 'bin')
    const alias = path.join(root, 'WindowsApps')
    await npmCodex(runtime)
    await executable(path.join(resources, 'codex.exe'))
    await executable(path.join(alias, 'claude.exe'))
    await executable(path.join(prefix, 'agy.exe'))
    vi.mocked(readWindowsLivePath).mockResolvedValue([runtime, resources, alias, prefix + '\\..\\custom npm'].join(';'))
    expect(await detectLocalPrograms(home)).toEqual({})
  })

  it('checks the expanded directory name for a short alias of a managed runtime', async () => {
    await executable(path.join(prefix, 'codex.exe'))
    vi.spyOn(fs, 'realpath').mockResolvedValueOnce(path.join(root, 'agent-runtimes', 'codex'))
    expect(await detectLocalPrograms(home)).toEqual({})
  })

  it('rejects stray, spoofed and oversized shims, mismatched packages and missing bin targets', async () => {
    const pkg = await npmCodex(prefix)
    const shim = path.join(prefix, 'codex.cmd')
    await write(shim, 'echo forged\r\n' + codexShim)
    expect(await detectLocalPrograms(home)).toEqual({})
    await write(shim, ' '.repeat(65536) + codexShim)
    expect(await detectLocalPrograms(home)).toEqual({})
    await write(shim, codexShim)
    await fs.unlink(path.join(pkg, 'bin', 'codex.js'))
    expect(await detectLocalPrograms(home)).toEqual({})
    await npmCodex(prefix)
    await write(path.join(pkg, 'package.json'), '{"name":"other","bin":"bin/codex.js","version":"0.179.0"}')
    expect(await detectLocalPrograms(home)).toEqual({})
    await write(path.join(pkg, 'package.json'), '{"name":"@openai/codex","bin":"../../outside.js","version":"0.179.0"}')
    expect(await detectLocalPrograms(home)).toEqual({})
  })

  it('rejects a redirected npm package even when the shell wrapper is valid', async () => {
    const pkg = await npmCodex(prefix)
    const inspect = files.findReparseComponent
    vi.spyOn(files, 'findReparseComponent').mockImplementation((file) => file === pkg
      ? { component: file, target: path.join(root, 'agent-runtimes') }
      : inspect(file))
    expect(await detectLocalPrograms(home)).toEqual({})
  })

  it('keeps other installations if the bounded reader rejects one executable', async () => {
    const file = path.join(home, '.local', 'bin', 'claude.exe')
    await executable(file)
    await executable(path.join(home, '.local', 'bin', 'codex.exe'))
    const read = bounded.readBoundedFilePrefix
    vi.spyOn(bounded, 'readBoundedFilePrefix').mockImplementation((target, limit, label) => target === file
      ? Promise.reject(new Error('not a single-link regular file'))
      : read(target, limit, label))
    expect(await detectLocalPrograms(home)).toEqual({ codex: {} })
  })
})
