import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { windowsSystemExecutable } from './command-runner'
import {
  buildCliTerminalAccessPlan,
  buildEnsureUserPathScript,
  buildRemoveUserPathScript,
  createCliTerminalAccess,
  ensureDirectoryOnWindowsUserPath,
  isNpmPowerShellShim,
  parseEnsureUserPathOutput,
  parseRemoveUserPathOutput,
  pathListIncludesDirectory,
  removeDirectoryFromWindowsUserPath,
  removeNpmPowerShellShim,
} from './windows-cli-shell-access'

// Verbatim output of npm's cmd-shim 7.0.0 for a JS bin with a node shebang.
const codexShim = [
  '#!/usr/bin/env pwsh',
  '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
  '',
  '$exe=""',
  'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
  '  # Fix case when both the Windows and Linux builds of Node',
  '  # are installed in the same directory',
  '  $exe=".exe"',
  '}',
  '$ret=0',
  'if (Test-Path "$basedir/node$exe") {',
  '  # Support pipeline input',
  '  if ($MyInvocation.ExpectingInput) {',
  '    $input | & "$basedir/node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
  '  } else {',
  '    & "$basedir/node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
  '  }',
  '  $ret=$LASTEXITCODE',
  '} else {',
  '  # Support pipeline input',
  '  if ($MyInvocation.ExpectingInput) {',
  '    $input | & "node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
  '  } else {',
  '    & "node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
  '  }',
  '  $ret=$LASTEXITCODE',
  '}',
  'exit $ret',
  '',
].join('\n')

// Same generator for a native bin (Claude Code ships bin/claude.exe).
const claudeShim = [
  '#!/usr/bin/env pwsh',
  '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
  '',
  '$exe=""',
  'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
  '  # Fix case when both the Windows and Linux builds of Node',
  '  # are installed in the same directory',
  '  $exe=".exe"',
  '}',
  '# Support pipeline input',
  'if ($MyInvocation.ExpectingInput) {',
  '  $input | & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   $args',
  '} else {',
  '  & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   $args',
  '}',
  'exit $LASTEXITCODE',
  '',
].join('\n')

const temporaryDirectories: string[] = []

function binDirectory(): string {
  // macOS puts the temp directory behind /var -> /private/var, which the
  // reparse-point guard would (rightly) refuse.
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ps1-shim-')))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('isNpmPowerShellShim', () => {
  it('recognises the shims npm writes for a JS bin and for a native bin', () => {
    expect(isNpmPowerShellShim(codexShim, '@openai/codex')).toBe(true)
    expect(isNpmPowerShellShim(claudeShim, '@anthropic-ai/claude-code')).toBe(true)
  })

  it('recognises a shim that was saved with CRLF line endings', () => {
    expect(isNpmPowerShellShim(codexShim.replace(/\n/g, '\r\n'), '@openai/codex')).toBe(true)
  })

  it('rejects a shim that points into another package with the same command name', () => {
    expect(isNpmPowerShellShim(codexShim, '@anthropic-ai/claude-code')).toBe(false)
    expect(isNpmPowerShellShim(codexShim, '@openai/codex-other')).toBe(false)
  })

  it('rejects a script the user wrote by hand', () => {
    expect(isNpmPowerShellShim('& "C:\\tools\\claude.exe" $args\n', '@anthropic-ai/claude-code')).toBe(false)
    expect(isNpmPowerShellShim(`# my wrapper\n${claudeShim}`, '@anthropic-ai/claude-code')).toBe(false)
  })
})

describe('removeNpmPowerShellShim', () => {
  it('removes the npm .ps1 and keeps the .cmd PowerShell falls back to', async () => {
    const directory = binDirectory()
    fs.writeFileSync(path.join(directory, 'claude.ps1'), claudeShim)
    fs.writeFileSync(path.join(directory, 'claude.cmd'), '@ECHO off\r\n')

    await expect(removeNpmPowerShellShim({
      binDirectory: directory,
      command: 'claude',
      packageName: '@anthropic-ai/claude-code',
    })).resolves.toBe('removed')

    expect(fs.existsSync(path.join(directory, 'claude.ps1'))).toBe(false)
    expect(fs.existsSync(path.join(directory, 'claude.cmd'))).toBe(true)
  })

  it('reports absent when there is no .ps1 to remove', async () => {
    const directory = binDirectory()
    fs.writeFileSync(path.join(directory, 'codex.cmd'), '@ECHO off\r\n')

    await expect(removeNpmPowerShellShim({
      binDirectory: directory,
      command: 'codex',
      packageName: '@openai/codex',
    })).resolves.toBe('absent')
  })

  it('keeps the .ps1 when no .cmd sits next to it', async () => {
    const directory = binDirectory()
    fs.writeFileSync(path.join(directory, 'codex.ps1'), codexShim)

    await expect(removeNpmPowerShellShim({
      binDirectory: directory,
      command: 'codex',
      packageName: '@openai/codex',
    })).resolves.toBe('kept')
    expect(fs.existsSync(path.join(directory, 'codex.ps1'))).toBe(true)
  })

  it('keeps a .ps1 that is not the npm shim for this package', async () => {
    const directory = binDirectory()
    fs.writeFileSync(path.join(directory, 'codex.ps1'), '& "D:\\my\\codex.exe" $args\n')
    fs.writeFileSync(path.join(directory, 'codex.cmd'), '@ECHO off\r\n')

    await expect(removeNpmPowerShellShim({
      binDirectory: directory,
      command: 'codex',
      packageName: '@openai/codex',
    })).resolves.toBe('kept')
    expect(fs.readFileSync(path.join(directory, 'codex.ps1'), 'utf8')).toContain('D:\\my\\codex.exe')
  })

  it('keeps a .ps1 that has a second hard link', async () => {
    const directory = binDirectory()
    const elsewhere = path.join(directory, 'elsewhere.ps1')
    fs.writeFileSync(elsewhere, codexShim)
    fs.linkSync(elsewhere, path.join(directory, 'codex.ps1'))
    fs.writeFileSync(path.join(directory, 'codex.cmd'), '@ECHO off\r\n')

    await expect(removeNpmPowerShellShim({
      binDirectory: directory,
      command: 'codex',
      packageName: '@openai/codex',
    })).resolves.toBe('kept')
    expect(fs.existsSync(path.join(directory, 'codex.ps1'))).toBe(true)
  })

  // Creating symlinks needs Developer Mode or elevation on Windows (#40).
  it.skipIf(process.platform === 'win32')('keeps a .ps1 that is a symbolic link', async () => {
    const directory = binDirectory()
    const target = path.join(directory, 'target.ps1')
    fs.writeFileSync(target, codexShim)
    fs.symlinkSync(target, path.join(directory, 'codex.ps1'))
    fs.writeFileSync(path.join(directory, 'codex.cmd'), '@ECHO off\r\n')

    await expect(removeNpmPowerShellShim({
      binDirectory: directory,
      command: 'codex',
      packageName: '@openai/codex',
    })).resolves.toBe('kept')
    expect(fs.existsSync(target)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('refuses a bin directory reached through a symbolic link', async () => {
    const real = binDirectory()
    fs.writeFileSync(path.join(real, 'codex.ps1'), codexShim)
    fs.writeFileSync(path.join(real, 'codex.cmd'), '@ECHO off\r\n')
    const link = path.join(binDirectory(), 'redirected')
    fs.symlinkSync(real, link)

    await expect(removeNpmPowerShellShim({
      binDirectory: link,
      command: 'codex',
      packageName: '@openai/codex',
    })).rejects.toThrow('命令行启动文件不能经过符号链接或目录联接')
    expect(fs.existsSync(path.join(real, 'codex.ps1'))).toBe(true)
  })
})

describe('pathListIncludesDirectory', () => {
  it('matches entries case-insensitively and ignores a trailing separator or quotes', () => {
    const pathValue = 'C:\\Windows\\system32;"C:\\Users\\Ann\\AppData\\Roaming\\npm\\";C:\\Program Files\\nodejs\\'
    expect(pathListIncludesDirectory(pathValue, 'c:\\users\\ann\\appdata\\roaming\\npm')).toBe(true)
    expect(pathListIncludesDirectory(pathValue, 'C:\\Program Files\\nodejs')).toBe(true)
  })

  it('does not treat a parent or sibling directory as a match', () => {
    const pathValue = 'C:\\Users\\Ann\\AppData\\Roaming;C:\\Users\\Ann\\AppData\\Roaming\\npm-cache'
    expect(pathListIncludesDirectory(pathValue, 'C:\\Users\\Ann\\AppData\\Roaming\\npm')).toBe(false)
  })

  it('is false for a missing or empty PATH', () => {
    expect(pathListIncludesDirectory(undefined, 'C:\\npm')).toBe(false)
    expect(pathListIncludesDirectory(';;', 'C:\\npm')).toBe(false)
  })
})

describe('buildEnsureUserPathScript', () => {
  const script = buildEnsureUserPathScript()

  it('reads the raw user PATH so %VAR% entries are written back unexpanded', () => {
    expect(script).toContain('DoNotExpandEnvironmentNames')
    expect(script).toContain('$key.SetValue("Path", $next, $kind)')
    // SetEnvironmentVariable("Path", ...) would store the expanded text as REG_SZ.
    expect(script).not.toContain('SetEnvironmentVariable("Path"')
  })

  it('takes the directory from the environment instead of splicing it into the script', () => {
    expect(script).toContain('$env:XINGMANG_ADD_PATH')
  })

  it('never touches the machine PATH or the execution policy', () => {
    expect(script).not.toContain('LocalMachine')
    expect(script).not.toMatch(/SetEnvironmentVariable\([^)]*"Machine"/)
    expect(script).not.toMatch(/ExecutionPolicy/i)
    expect(script).toContain('[Microsoft.Win32.Registry]::CurrentUser')
  })
})

describe('parseEnsureUserPathOutput', () => {
  it('takes the last non-empty line', () => {
    expect(parseEnsureUserPathOutput('added\r\n')).toBe('added')
    expect(parseEnsureUserPathOutput('\r\npresent\r\n\r\n')).toBe('present')
  })

  it('throws on anything else', () => {
    expect(() => parseEnsureUserPathOutput('')).toThrow('无法确认')
    expect(() => parseEnsureUserPathOutput('Access is denied.')).toThrow('无法确认')
  })
})

describe('ensureDirectoryOnWindowsUserPath', () => {
  it('checks the registry for a workbench install even when the inherited PATH still contains the directory', async () => {
    const runPowerShell = vi.fn(async () => 'added')
    const controller = new AbortController()
    const assertCurrent = vi.fn()
    await expect(ensureDirectoryOnWindowsUserPath('C:\\npm', {
      inheritedPath: 'C:\\Windows;C:\\npm',
      assertCurrent,
      signal: controller.signal,
      runPowerShell,
    })).resolves.toBe('added')
    expect(runPowerShell).toHaveBeenCalledWith(buildEnsureUserPathScript(), expect.objectContaining({ XINGMANG_ADD_PATH: 'C:\\npm' }), controller.signal)
    expect(assertCurrent).toHaveBeenCalled()
  })

  it('refuses to start PowerShell after revocation and checks again after the script completes', async () => {
    let current = false
    const runPowerShell = vi.fn(async () => { current = false; return 'added' })
    const options = {
      inheritedPath: '',
      assertCurrent: () => { if (!current) throw new Error('已停用') },
      runPowerShell,
    }
    await expect(ensureDirectoryOnWindowsUserPath('C:\\npm', options)).rejects.toThrow('已停用')
    expect(runPowerShell).not.toHaveBeenCalled()
    current = true
    await expect(ensureDirectoryOnWindowsUserPath('C:\\npm', options)).rejects.toThrow('已停用')
    expect(runPowerShell).toHaveBeenCalledOnce()
  })

  it('does not report success when a PATH update completes during cancellation', async () => {
    const controller = new AbortController()
    const runPowerShell = vi.fn(async () => { controller.abort(new Error('已取消')); return 'added' })
    const options = { inheritedPath: '', signal: controller.signal, assertCurrent: () => {}, runPowerShell }
    await expect(ensureDirectoryOnWindowsUserPath('C:\\npm', options)).rejects.toThrow('已取消')
    await expect(ensureDirectoryOnWindowsUserPath('C:\\npm', options)).rejects.toThrow('已取消')
    expect(runPowerShell).toHaveBeenCalledOnce()
  })

  it('starts no PowerShell when the inherited PATH already lists the directory', async () => {
    const runPowerShell = vi.fn(async () => 'added')

    await expect(ensureDirectoryOnWindowsUserPath('C:\\Users\\Ann\\AppData\\Roaming\\npm', {
      inheritedPath: 'C:\\Windows;C:\\Users\\Ann\\AppData\\Roaming\\npm',
      runPowerShell,
    })).resolves.toBe('present')
    expect(runPowerShell).not.toHaveBeenCalled()
  })

  it('hands the directory to PowerShell through the environment', async () => {
    const runPowerShell = vi.fn(async (_script: string, _env: NodeJS.ProcessEnv) => 'added\r\n')

    await expect(ensureDirectoryOnWindowsUserPath('C:\\ProgramData\\XingMangAI\\Cli\\npm', {
      inheritedPath: 'C:\\Windows',
      runPowerShell,
    })).resolves.toBe('added')
    expect(runPowerShell).toHaveBeenCalledTimes(1)
    const [script, env] = runPowerShell.mock.calls[0]
    expect(script).toBe(buildEnsureUserPathScript())
    expect(env.XINGMANG_ADD_PATH).toBe('C:\\ProgramData\\XingMangAI\\Cli\\npm')
    // Only the ConstrainedLanguage branch runs them, and only by System32's absolute path (I14).
    expect(env.XINGMANG_REG_EXE).toBe(windowsSystemExecutable('reg.exe'))
    expect(env.XINGMANG_SETX_EXE).toBe(windowsSystemExecutable('setx.exe'))
  })

  it('rejects a directory that would split into several PATH entries', async () => {
    const runPowerShell = vi.fn(async () => 'added')

    await expect(ensureDirectoryOnWindowsUserPath('C:\\npm;C:\\evil', { inheritedPath: '', runPowerShell }))
      .rejects.toThrow('命令行工具目录无效')
    await expect(ensureDirectoryOnWindowsUserPath('npm', { inheritedPath: '', runPowerShell }))
      .rejects.toThrow('命令行工具目录无效')
    expect(runPowerShell).not.toHaveBeenCalled()
  })
})

describe('Windows workbench PATH receipts', () => {
  const directory = 'C:\\ProgramData\\XingMangAI\\Cli\\native\\grok'
  const receiptId = '11111111-1111-4111-8111-111111111111'
  const otherId = '22222222-2222-4222-8222-222222222222'

  function registry(raw = '%USERPROFILE%\\bin;C:\\Tools;', kind = 'ExpandString', target = directory) {
    const state = { raw, kind, receipt: '' }
    const controller = new AbortController()
    let afterWrite: () => void = () => {}
    const runPowerShell = vi.fn(async (_script: string, env: NodeJS.ProcessEnv) => {
      const action = env.XINGMANG_GROK_ACTION
      if (action === 'inspect') return JSON.stringify(state)
      if (!action) return env.XINGMANG_REMOVE_PATH ? 'absent' : 'present'
      expect(env.XINGMANG_GROK_EXPECTED_PATH).toBe(state.kind + '|' + state.raw)
      expect(env.XINGMANG_GROK_EXPECTED_RECEIPT).toBe('|' + state.receipt)
      if (action === 'add') {
        if (pathListIncludesDirectory(state.raw, target)) return 'present'
        state.receipt = env.XINGMANG_GROK_RECEIPT!
        state.raw = state.raw ? state.raw + ';' + target : target
        if (state.kind === 'Absent') state.kind = 'ExpandString'
        afterWrite()
        return 'added'
      }
      if (action === 'restore') {
        state.kind = env.XINGMANG_GROK_RESTORE_KIND!
        state.raw = state.raw.slice(0, Math.max(0, state.raw.lastIndexOf(';')))
        state.receipt = ''
        return 'removed'
      }
      if (action === 'discard') state.receipt = ''
      return 'absent'
    })
    return {
      state, controller, runPowerShell,
      onWrite: (callback: () => void) => { afterWrite = callback },
      add: () => ensureDirectoryOnWindowsUserPath(target, {
        inheritedPath: '', receiptId, assertCurrent: () => {}, signal: controller.signal, runPowerShell,
      }),
      remove: (id?: string) => removeDirectoryFromWindowsUserPath(target, {
        onlyOwnedGrok: true, receiptId: id, runPowerShell,
      }),
    }
  }

  it.each([
    ['claude', 'broadcast'], ['codex', 'revoked'], ['claude', 'aborted'], ['codex', 'present'],
    ['claude', 'edited'], ['codex', 'replaced'], ['codex', 'added'],
  ] as const)('undoes only the managed %s workbench append on rollback (%s)', async (provider, outcome) => {
    const prefix = binDirectory()
    const initial = outcome === 'present' ? prefix : '%USERPROFILE%\\private-bin;C:\\Tools;'
    const fixture = registry(initial, 'ExpandString', prefix)
    const log = vi.fn()
    const events: string[] = []
    let current = true
    let rollback!: () => Promise<void>
    const removeUserPath = vi.fn((directory: string, receiptId?: string) =>
      removeDirectoryFromWindowsUserPath(directory, { receiptId, runPowerShell: fixture.runPowerShell }))
    const access = createCliTerminalAccess({
      platform: 'win32', executionMode: 'trusted-only', isManaged: installation => installation.npmPrefix === prefix,
      ensureUserPath: (directory, assertCurrent, signal, receiptId) => {
        events.push('ensure')
        return ensureDirectoryOnWindowsUserPath(directory, { assertCurrent, signal, receiptId, runPowerShell: fixture.runPowerShell })
      },
      removeUserPath,
      log,
    })
    fixture.onWrite(() => {
      if (outcome === 'broadcast') throw new Error('broadcast failed: ' + fixture.state.raw)
      if (outcome === 'revoked') current = false
      if (outcome === 'aborted') fixture.controller.abort(new Error('已取消'))
    })
    const job = access.prepare({
      provider, installation: { source: 'npm', npmPrefix: prefix },
      registerRollback: undo => { events.push('registered'); rollback = undo },
    }, 'install', () => { if (!current) throw new Error('已撤权') }, fixture.controller.signal)
    if (outcome === 'broadcast') await expect(job).rejects.toThrow('PATH')
    else if (outcome === 'revoked') await expect(job).rejects.toThrow('已撤权')
    else if (outcome === 'aborted') await expect(job).rejects.toThrow('已取消')
    else await job
    expect(events).toEqual(['registered', 'ensure'])
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-bin')
    if (outcome === 'present') {
      await rollback()
      expect(removeUserPath).not.toHaveBeenCalled()
      expect(fixture.state.raw).toBe(initial)
      return
    }
    const id = fixture.state.receipt.split(':')[1]
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(fixture.state.receipt).not.toContain('private-bin')
    expect(fixture.state.raw).toBe(initial + ';' + prefix)
    if (outcome === 'edited') fixture.state.raw += ';D:\\New'
    if (outcome === 'replaced') fixture.state.receipt = fixture.state.receipt.replace(id, otherId)
    const beforeRollback = fixture.state.raw
    await rollback()
    expect(removeUserPath.mock.calls).toEqual([[prefix, id]])
    expect(fixture.state.raw).toBe(outcome === 'edited' || outcome === 'replaced' ? beforeRollback : initial)
    if (outcome === 'replaced') expect(fixture.state.receipt).toContain(otherId)
    else expect(fixture.state.receipt).toBe('')
  })

  it('preserves later edits with random inputs even when the managed npm directory is still last', async () => {
    const prefix = 'C:\\ProgramData\\XingMangAI\\Cli\\npm'
    const fragment = fc.string({ unit: fc.constantFrom(...'Aab2 中文\\;-%_"'), maxLength: 60 })
    await fc.assert(fc.asyncProperty(fragment, fragment, async (existing, inserted) => {
      const fixture = registry('C:\\Tools;' + existing, 'ExpandString', prefix)
      await expect(fixture.add()).resolves.toBe('added')
      const edited = 'D:\\' + inserted + ';' + fixture.state.raw
      fixture.state.raw = edited
      await expect(fixture.remove(receiptId)).resolves.toBe('absent')
      expect(fixture.state.raw).toBe(edited)
      expect(fixture.state.receipt).toBe('')
    }), { numRuns: 32 })
  })

  it.each(['broadcast', 'timeout', 'abort'])('recovers an already written PATH after %s even if the script result is lost', async (failure) => {
    const fixture = registry()
    const initial = { ...fixture.state }
    fixture.onWrite(() => {
      if (failure === 'abort') fixture.controller.abort(new Error(failure))
      else throw new Error(failure)
    })
    await expect(fixture.add()).rejects.toThrow(failure)
    expect(fixture.state.receipt).toContain(receiptId)
    expect(fixture.state.receipt).not.toContain('USERPROFILE')
    expect(fixture.state.receipt).not.toContain(directory)
    await expect(fixture.remove(otherId)).resolves.toBe('absent')
    expect(fixture.state.raw).toContain(directory)
    await expect(fixture.remove(receiptId)).resolves.toBe('removed')
    expect(fixture.state).toEqual(initial)
    await expect(fixture.remove(receiptId)).resolves.toBe('absent')
  })

  it.each(['Absent', 'String', 'ExpandString'])('restores the original %s value on uninstall without an in-memory receipt', async (kind) => {
    const fixture = registry(kind === 'Absent' ? '' : 'C:\\Tools;;', kind)
    const initial = { ...fixture.state }
    await expect(fixture.add()).resolves.toBe('added')
    await expect(fixture.remove()).resolves.toBe('removed')
    expect(fixture.state).toEqual(initial)
  })

  it('preserves a preexisting PATH entry when neither this installation nor the uninstaller owns it', async () => {
    const fixture = registry(directory)
    await expect(fixture.add()).resolves.toBe('present')
    await expect(fixture.remove()).resolves.toBe('absent')
    expect(fixture.state.raw).toBe(directory)
    expect(fixture.runPowerShell.mock.calls.map(([, env]) => env.XINGMANG_GROK_ACTION)).not.toContain('restore')
  })

  it.each(['prefix', 'suffix', 'kind', 'case'])('leaves externally changed PATH %s alone even if the added directory is still there', async (edit) => {
    const fixture = registry()
    await expect(fixture.add()).resolves.toBe('added')
    if (edit === 'prefix') fixture.state.raw = 'D:\\New;' + fixture.state.raw
    if (edit === 'suffix') fixture.state.raw += ';D:\\New'
    if (edit === 'kind') fixture.state.kind = 'String'
    if (edit === 'case') fixture.state.raw = fixture.state.raw.toLowerCase()
    const edited = fixture.state.raw
    await expect(fixture.remove(receiptId)).resolves.toBe('absent')
    expect(fixture.state.raw).toBe(edited)
    expect(fixture.state.receipt).toBe('')
  })
})

describe('buildRemoveUserPathScript', () => {
  const script = buildRemoveUserPathScript()

  // The old clean-up read and wrote PATH through [Environment], which stores the
  // expanded text as REG_SZ and froze every %VAR% entry the user kept (已知48).
  it('reads and writes the raw user PATH so the entries that stay keep their %VAR% form', () => {
    expect(script).toContain('DoNotExpandEnvironmentNames')
    expect(script).toContain('$key.SetValue("Path", ($kept -join ";"), $kind)')
    expect(script).not.toContain('SetEnvironmentVariable("Path"')
    expect(script).not.toContain('GetEnvironmentVariable("Path"')
  })

  it('expands an entry only to compare it, so a %USERPROFILE% spelling of the directory goes too', () => {
    expect(script).toContain('[Environment]::ExpandEnvironmentVariables($entry.Trim().Trim(\'"\'))')
  })

  it('writes nothing when no entry matches', () => {
    const bail = script.indexOf('if (-not $removed) { "absent"; return }')
    expect(bail).toBeGreaterThan(-1)
    expect(bail).toBeLessThan(script.indexOf('$key.SetValue('))
  })

  it('takes the directory from the environment instead of splicing it into the script', () => {
    expect(script).toContain('$env:XINGMANG_REMOVE_PATH')
  })

  it('never touches the machine PATH or the execution policy', () => {
    expect(script).not.toContain('LocalMachine')
    expect(script).not.toContain('"Machine"')
    expect(script).not.toMatch(/ExecutionPolicy/i)
    expect(script).toContain('[Microsoft.Win32.Registry]::CurrentUser')
  })
})

describe('parseRemoveUserPathOutput', () => {
  it('takes the last non-empty line', () => {
    expect(parseRemoveUserPathOutput('removed\r\n')).toBe('removed')
    expect(parseRemoveUserPathOutput('\r\nabsent\r\n\r\n')).toBe('absent')
  })

  it('throws on anything else', () => {
    expect(() => parseRemoveUserPathOutput('')).toThrow('无法确认')
    expect(() => parseRemoveUserPathOutput('Access is denied.')).toThrow('无法确认')
  })
})

describe('removeDirectoryFromWindowsUserPath', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('hands the directory to PowerShell through the trusted environment', async () => {
    vi.stubEnv('NODE_OPTIONS', '--require C:\\Users\\Ann\\evil.js')
    const runPowerShell = vi.fn(async (_script: string, _env: NodeJS.ProcessEnv) => 'removed\r\n')

    await expect(removeDirectoryFromWindowsUserPath('C:\\Users\\Ann\\.grok\\bin', { runPowerShell })).resolves.toBe('removed')
    expect(runPowerShell).toHaveBeenCalledTimes(1)
    const [script, env] = runPowerShell.mock.calls[0]
    expect(script).toBe(buildRemoveUserPathScript())
    expect(env.XINGMANG_REMOVE_PATH).toBe('C:\\Users\\Ann\\.grok\\bin')
    expect(env.XINGMANG_REG_EXE).toBe(windowsSystemExecutable('reg.exe'))
    expect(env.XINGMANG_SETX_EXE).toBe(windowsSystemExecutable('setx.exe'))
    // The uninstall may run under an elevated token.
    expect(env.NODE_OPTIONS).toBeUndefined()
  })

  it('rejects a directory that would split into several PATH entries', async () => {
    const runPowerShell = vi.fn(async () => 'removed')

    await expect(removeDirectoryFromWindowsUserPath('C:\\grok;C:\\Windows', { runPowerShell }))
      .rejects.toThrow('命令行工具目录无效')
    await expect(removeDirectoryFromWindowsUserPath('.grok\\bin', { runPowerShell }))
      .rejects.toThrow('命令行工具目录无效')
    expect(runPowerShell).not.toHaveBeenCalled()
  })
})

describe('buildCliTerminalAccessPlan', () => {
  const base = {
    platform: 'win32' as const,
    executionMode: 'same-user' as const,
    source: 'npm' as const,
    npmPrefix: 'C:\\Users\\Ann\\AppData\\Roaming\\npm',
    managed: false,
    reason: 'install' as const,
  }

  it('cleans the shim and checks PATH right after a same-user npm install', () => {
    expect(buildCliTerminalAccessPlan(base)).toEqual({ binDirectory: base.npmPrefix, ensureUserPath: true })
  })

  it('only cleans the shim at startup, without starting PowerShell for PATH', () => {
    expect(buildCliTerminalAccessPlan({ ...base, reason: 'startup' }))
      .toEqual({ binDirectory: base.npmPrefix, ensureUserPath: false })
  })

  it('leaves user-writable directories alone under an elevated token', () => {
    expect(buildCliTerminalAccessPlan({ ...base, executionMode: 'trusted-only' }).binDirectory).toBeNull()
    expect(buildCliTerminalAccessPlan({
      ...base,
      executionMode: 'trusted-only',
      managed: true,
      npmPrefix: 'C:\\ProgramData\\XingMangAI\\Cli\\npm',
    })).toEqual({ binDirectory: 'C:\\ProgramData\\XingMangAI\\Cli\\npm', ensureUserPath: true })
  })

  it('does nothing for native installs, installs without a prefix, or other platforms', () => {
    expect(buildCliTerminalAccessPlan({ ...base, source: 'native' }).binDirectory).toBeNull()
    expect(buildCliTerminalAccessPlan({ ...base, npmPrefix: null }).binDirectory).toBeNull()
    expect(buildCliTerminalAccessPlan({ ...base, platform: 'darwin' }).binDirectory).toBeNull()
  })
})

// Runs on every platform, real Windows included: the Windows behaviour here is
// plain file removal, so only the platform the service reports is faked.
describe('createCliTerminalAccess', () => {
  function npmPrefixWithShims(...commands: Array<'claude' | 'codex'>): string {
    const prefix = binDirectory()
    for (const command of commands) {
      fs.writeFileSync(path.join(prefix, `${command}.cmd`), '@ECHO off\r\n')
      fs.writeFileSync(path.join(prefix, `${command}.ps1`), command === 'claude' ? claudeShim : codexShim)
    }
    return prefix
  }

  function npmInstall(prefix: string) {
    return { source: 'npm' as const, npmPrefix: prefix }
  }

  it('rechecks the macOS profile for each workbench install even after startup found an existing stamp', async () => {
    const ensureShellProfile = vi.fn(async (reason: 'startup' | 'install') => reason === 'startup' ? 'already-handled' : 'added')
    const access = createCliTerminalAccess({ platform: 'darwin', executionMode: 'same-user', isManaged: () => true, ensureShellProfile })
    const target = { provider: 'codex' as const, installation: npmInstall('/Users/ann/npm') }
    await access.sweepOnce([target, target])
    const first = vi.fn()
    const second = vi.fn()
    await access.prepare(target, 'install', first)
    await access.prepare(target, 'install', second)
    expect(ensureShellProfile.mock.calls).toEqual([['startup'], ['install', first], ['install', second]])
  })

  it('rechecks Windows PATH with the current workbench guard even after a previous install succeeded', async () => {
    const ensureUserPath = vi.fn(async () => 'present' as const)
    const access = createCliTerminalAccess({ platform: 'win32', executionMode: 'same-user', isManaged: () => true, ensureUserPath })
    const prefix = binDirectory()
    const target = { provider: 'codex' as const, installation: npmInstall(prefix) }
    const first = vi.fn()
    const second = vi.fn()
    const controller = new AbortController()
    await access.prepare(target, 'install')
    await access.prepare(target, 'install', first, controller.signal)
    await access.prepare(target, 'install', second, controller.signal)
    expect(ensureUserPath.mock.calls).toEqual([[prefix], [prefix, first, controller.signal], [prefix, second, controller.signal]])
  })

  it.each(['unmanaged', 'unreadable', 'no rollback'] as const)('refuses a managed npm transaction before touching an unsafe target (%s)', async reason => {
    const prefix = npmPrefixWithShims('claude')
    const ensureUserPath = vi.fn(async () => 'added' as const)
    const registerRollback = vi.fn()
    const access = createCliTerminalAccess({
      platform: 'win32', executionMode: reason === 'unmanaged' ? 'same-user' : 'trusted-only',
      isManaged: () => {
        if (reason === 'unreadable') throw new Error('无法确认目录')
        return reason !== 'unmanaged'
      },
      ensureUserPath, removeUserPath: reason === 'no rollback' ? undefined : async () => 'removed',
    })
    await expect(access.prepare({
      provider: 'claude', installation: npmInstall(prefix), registerRollback,
    }, 'install', () => {})).rejects.toThrow('PATH')
    expect(ensureUserPath).not.toHaveBeenCalled()
    expect(registerRollback).not.toHaveBeenCalled()
    expect(fs.readFileSync(path.join(prefix, 'claude.ps1'), 'utf8')).toBe(claudeShim)
  })

  it.each(['darwin', 'win32'] as const)('rechecks authorization after an earlier %s task and recovers from revocation', async (platform) => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const check = vi.fn(async () => { await held; return 'added' as const })
    const access = createCliTerminalAccess({
      platform, executionMode: 'same-user', isManaged: () => true, ensureShellProfile: check, ensureUserPath: check,
    })
    const target = { provider: 'codex' as const, installation: npmInstall(binDirectory()) }
    await access.prepare(target, 'install')
    let current = true
    const job = access.prepare(target, 'install', () => { if (!current) throw new Error('已停用') })
    await new Promise<void>((resolve) => setImmediate(resolve))
    current = false
    release()
    await expect(job).rejects.toThrow('已停用')
    expect(check).toHaveBeenCalledOnce()
    await access.prepare(target, 'install', () => {})
    expect(check).toHaveBeenCalledTimes(2)
  })

  it.each(['same-user', 'trusted-only'] as const)('only prepares an explicitly verified native Windows Grok directory for a workbench install in %s mode', async (executionMode) => {
    const ensureUserPath = vi.fn(async () => 'added' as const)
    const access = createCliTerminalAccess({ platform: 'win32', executionMode, isManaged: () => false, ensureUserPath })
    const nativeGrokDirectory = npmPrefixWithShims('codex')
    const target = { provider: 'grok' as const, installation: { source: 'native' as const, npmPrefix: null }, nativeGrokDirectory }
    const assertCurrent = vi.fn()
    const controller = new AbortController()
    await access.prepare(target, 'startup', assertCurrent)
    await access.prepare(target, 'install')
    await access.prepare({ ...target, provider: 'codex' }, 'install', assertCurrent)
    await access.prepare({ ...target, nativeGrokDirectory: undefined }, 'install', assertCurrent)
    expect(ensureUserPath).not.toHaveBeenCalled()
    await access.prepare(target, 'install', assertCurrent, controller.signal)
    expect(ensureUserPath).toHaveBeenCalledOnce()
    expect(ensureUserPath).toHaveBeenCalledWith(nativeGrokDirectory, assertCurrent, controller.signal, expect.any(String))
    expect(fs.existsSync(path.join(nativeGrokDirectory, 'codex.ps1'))).toBe(true)
  })

  it('reports a failed native Windows Grok PATH update to the workbench transaction and allows retry', async () => {
    const ensureUserPath = vi.fn().mockRejectedValueOnce(new Error('不可写')).mockResolvedValueOnce('added')
    const access = createCliTerminalAccess({ platform: 'win32', executionMode: 'same-user', isManaged: () => true, ensureUserPath })
    const target = { provider: 'grok' as const, installation: { source: 'native' as const, npmPrefix: null }, nativeGrokDirectory: binDirectory() }
    await expect(access.prepare(target, 'install', () => {})).rejects.toThrow('PATH')
    await access.prepare(target, 'install', () => {})
    expect(ensureUserPath).toHaveBeenCalledTimes(2)
  })

  it.each(['added', 'present', 'timeout', 'abort'] as const)('registers transaction cleanup before attempting a native Grok PATH write (%s)', async outcome => {
    const controller = new AbortController()
    let rollback: (() => Promise<void>) | undefined
    const removeUserPath = vi.fn(async () => 'removed' as const)
    const ensureUserPath = vi.fn(async (_path: string, _check?: () => void, _signal?: AbortSignal, _id?: string) => {
      expect(rollback).toBeTypeOf('function')
      if (outcome === 'timeout') throw new Error('timeout')
      if (outcome === 'abort') { controller.abort(new Error('停止安装')); return 'added' as const }
      return outcome
    })
    const access = createCliTerminalAccess({ platform: 'win32', executionMode: 'same-user', isManaged: () => false, ensureUserPath, removeUserPath })
    const nativeGrokDirectory = binDirectory()
    const job = access.prepare({
      provider: 'grok', installation: { source: 'native', npmPrefix: null }, nativeGrokDirectory,
      registerRollback: (undo) => { rollback = undo },
    }, 'install', () => {}, controller.signal)
    if (outcome === 'added' || outcome === 'present') await job
    else await expect(job).rejects.toThrow(outcome === 'abort' ? '停止安装' : 'PATH')
    expect(rollback).toBeTypeOf('function')
    const id = ensureUserPath.mock.calls[0][3]
    expect(id).toEqual(expect.any(String))
    await rollback!()
    if (outcome === 'present') expect(removeUserPath).not.toHaveBeenCalled()
    else expect(removeUserPath).toHaveBeenCalledWith(nativeGrokDirectory, id)
  })

  it('lets a pending Windows Grok PATH removal finish before a workbench reinstall checks the registry', async () => {
    let finish!: () => void
    const held = new Promise<void>((resolve) => { finish = resolve })
    const removeUserPath = vi.fn(async () => { await held; return 'removed' as const })
    const ensureUserPath = vi.fn(async () => 'added' as const)
    const access = createCliTerminalAccess({
      platform: 'win32', executionMode: 'same-user', isManaged: () => false, removeUserPath, ensureUserPath,
    })
    const nativeGrokDirectory = binDirectory()
    access.forgetUserPath('grok', nativeGrokDirectory)
    const job = access.prepare({
      provider: 'grok', installation: { source: 'native', npmPrefix: null }, nativeGrokDirectory,
    }, 'install', () => {})
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(removeUserPath).toHaveBeenCalledOnce()
      expect(ensureUserPath).not.toHaveBeenCalled()
    } finally {
      finish()
      await job
    }
    expect(ensureUserPath).toHaveBeenCalledOnce()
  })

  it.each(['win32', 'darwin', 'linux'] as const)('keeps workbench installs pending for the %s terminal changes', async (platform) => {
    const prefix = npmPrefixWithShims('codex')
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const entered = vi.fn()
    const access = createCliTerminalAccess({
      platform, executionMode: 'same-user', isManaged: () => true,
      ensureUserPath: async () => { entered('win32'); await held; return 'added' },
      ensureShellProfile: async () => { entered('darwin'); await held; return 'added' },
      syncTerminalCommands: async () => { entered('linux'); await held; return { outcome: 'added', skipped: [] } },
    })
    const target = { provider: 'codex' as const, installation: npmInstall(prefix) }
    // The shared Mac profile check can already be running for a classic install.
    if (platform === 'darwin') await access.prepare(target, 'install')
    let done = false
    const job = access.prepare(target, 'install', () => {}).then(() => { done = true })
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalledWith(platform))
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(done).toBe(false)
      expect(entered).toHaveBeenCalledOnce()
    } finally {
      release()
      await job
    }
    expect(fs.existsSync(path.join(prefix, 'codex.ps1'))).toBe(platform !== 'win32')
  })

  it('keeps the npm shim and leaves PATH alone if the workbench lease expires during its file checks', async () => {
    const prefix = npmPrefixWithShims('codex')
    const ensureUserPath = vi.fn(async () => 'added' as const)
    const access = createCliTerminalAccess({ platform: 'win32', executionMode: 'same-user', isManaged: () => false, ensureUserPath })
    let current = true
    const job = access.prepare({ provider: 'codex', installation: npmInstall(prefix) }, 'install', () => {
      if (!current) throw new Error('登录状态已变化')
    })
    current = false
    await expect(job).rejects.toThrow('登录状态已变化')
    expect(fs.readFileSync(path.join(prefix, 'codex.ps1'), 'utf8')).toBe(codexShim)
    expect(ensureUserPath).not.toHaveBeenCalled()
  })

  it('rechecks the workbench lease after a queued Linux sync without poisoning later installs', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const sync = vi.fn(async () => { await held; return { outcome: 'added', skipped: [] } })
    const access = createCliTerminalAccess({ platform: 'linux', executionMode: 'same-user', isManaged: () => true, syncTerminalCommands: sync })
    const target = { provider: 'codex' as const, installation: npmInstall('/home/ann/npm') }
    await access.prepare(target, 'install')
    let current = true
    const job = access.prepare(target, 'install', () => { if (!current) throw new Error('已停用') })
    current = false
    release()
    await expect(job).rejects.toThrow('已停用')
    expect(sync).toHaveBeenCalledOnce()
    await access.prepare(target, 'install', () => {})
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('sweeps the shims of detected installs once, without touching PATH', async () => {
    const prefix = npmPrefixWithShims('claude', 'codex')
    const ensureUserPath = vi.fn(async () => 'added' as const)
    const access = createCliTerminalAccess({
      platform: 'win32',
      executionMode: 'same-user',
      isManaged: () => false,
      ensureUserPath,
    })
    const targets = [
      { provider: 'claude' as const, installation: npmInstall(prefix) },
      { provider: 'codex' as const, installation: npmInstall(prefix) },
    ]

    await access.sweepOnce(targets)

    expect(fs.existsSync(path.join(prefix, 'claude.ps1'))).toBe(false)
    expect(fs.existsSync(path.join(prefix, 'codex.ps1'))).toBe(false)
    expect(fs.existsSync(path.join(prefix, 'claude.cmd'))).toBe(true)
    expect(ensureUserPath).not.toHaveBeenCalled()

    // Only the first scan of a session sweeps.
    fs.writeFileSync(path.join(prefix, 'claude.ps1'), claudeShim)
    await access.sweepOnce(targets)
    expect(fs.existsSync(path.join(prefix, 'claude.ps1'))).toBe(true)
  })

  it('removes the shim after an install and checks PATH once per directory', async () => {
    const prefix = npmPrefixWithShims('claude', 'codex')
    const ensureUserPath = vi.fn(async () => 'added' as const)
    const access = createCliTerminalAccess({
      platform: 'win32',
      executionMode: 'same-user',
      isManaged: () => false,
      ensureUserPath,
    })

    await access.prepare({ provider: 'claude', installation: npmInstall(prefix) }, 'install')
    await access.prepare({ provider: 'codex', installation: npmInstall(prefix) }, 'install')

    expect(fs.existsSync(path.join(prefix, 'claude.ps1'))).toBe(false)
    expect(fs.existsSync(path.join(prefix, 'codex.ps1'))).toBe(false)
    expect(ensureUserPath).toHaveBeenCalledTimes(1)
    expect(ensureUserPath).toHaveBeenCalledWith(prefix)
  })

  it('tries PATH again on the next install after a failure and logs the failure', async () => {
    const prefix = npmPrefixWithShims('claude')
    const ensureUserPath = vi.fn()
      .mockRejectedValueOnce(new Error('timed out'))
      .mockResolvedValueOnce('present')
    const log = vi.fn()
    const access = createCliTerminalAccess({
      platform: 'win32',
      executionMode: 'same-user',
      isManaged: () => false,
      ensureUserPath,
      log,
    })

    await access.prepare({ provider: 'claude', installation: npmInstall(prefix) }, 'install')
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('warn', 'cli.user-path.failed', expect.any(String), expect.objectContaining({ error: 'timed out' })))
    await access.prepare({ provider: 'claude', installation: npmInstall(prefix) }, 'install')

    expect(ensureUserPath).toHaveBeenCalledTimes(2)
  })

  it('logs a shim it cannot read instead of failing the install', async () => {
    const prefix = binDirectory()
    fs.writeFileSync(path.join(prefix, 'claude.cmd'), '@ECHO off\r\n')
    fs.writeFileSync(path.join(prefix, 'claude.ps1'), `${claudeShim}${'#'.repeat(70 * 1024)}`)
    const log = vi.fn()
    const access = createCliTerminalAccess({
      platform: 'win32',
      executionMode: 'same-user',
      isManaged: () => false,
      log,
    })

    await expect(access.prepare({ provider: 'claude', installation: npmInstall(prefix) }, 'install')).resolves.toBeUndefined()

    expect(fs.existsSync(path.join(prefix, 'claude.ps1'))).toBe(true)
    expect(log).toHaveBeenCalledWith('warn', 'cli.powershell-shim.failed', expect.any(String), expect.objectContaining({ provider: 'claude' }))
  })

  it('under an elevated token only touches the managed prefix', async () => {
    const userPrefix = npmPrefixWithShims('claude')
    const managedPrefix = npmPrefixWithShims('claude')
    const access = createCliTerminalAccess({
      platform: 'win32',
      executionMode: 'trusted-only',
      isManaged: (installation) => installation.npmPrefix === managedPrefix,
    })

    await access.prepare({ provider: 'claude', installation: npmInstall(userPrefix) }, 'install')
    await access.prepare({ provider: 'claude', installation: npmInstall(managedPrefix) }, 'install')

    expect(fs.existsSync(path.join(userPrefix, 'claude.ps1'))).toBe(true)
    expect(fs.existsSync(path.join(managedPrefix, 'claude.ps1'))).toBe(false)
  })

  it('leaves the files alone when the managed check itself fails', async () => {
    const prefix = npmPrefixWithShims('claude')
    const access = createCliTerminalAccess({
      platform: 'win32',
      executionMode: 'trusted-only',
      isManaged: () => { throw new Error('未找到可信的 Windows ProgramData 目录') },
    })

    await access.prepare({ provider: 'claude', installation: npmInstall(prefix) }, 'install')

    expect(fs.existsSync(path.join(prefix, 'claude.ps1'))).toBe(true)
  })

  it('touches no shim or PATH on macOS and checks the shell profile once per session instead', async () => {
    const prefix = npmPrefixWithShims('claude')
    const ensureUserPath = vi.fn(async () => 'added' as const)
    const ensureShellProfile = vi.fn(async () => 'added')
    const access = createCliTerminalAccess({
      platform: 'darwin',
      executionMode: 'same-user',
      isManaged: () => false,
      ensureUserPath,
      ensureShellProfile,
    })

    await access.sweepOnce([{ provider: 'claude', installation: npmInstall(prefix) }])
    expect(ensureShellProfile).not.toHaveBeenCalled()

    await access.prepare({ provider: 'claude', installation: npmInstall(prefix) }, 'install')
    await access.prepare({ provider: 'codex', installation: npmInstall(prefix) }, 'install')

    expect(fs.existsSync(path.join(prefix, 'claude.ps1'))).toBe(true)
    expect(ensureUserPath).not.toHaveBeenCalled()
    expect(ensureShellProfile).toHaveBeenCalledTimes(1)
    expect(ensureShellProfile).toHaveBeenCalledWith('install')
  })

  it('on macOS checks the shell profile at startup only for an install the app made', async () => {
    const prefix = binDirectory()
    const ensureShellProfile = vi.fn(async () => 'present')
    const access = createCliTerminalAccess({
      platform: 'darwin',
      executionMode: 'same-user',
      isManaged: (installation) => installation.npmPrefix === prefix,
      ensureShellProfile,
    })

    await access.sweepOnce([
      { provider: 'claude', installation: npmInstall('/opt/homebrew') },
      { provider: 'codex', installation: npmInstall(prefix) },
    ])

    expect(ensureShellProfile).toHaveBeenCalledTimes(1)
    expect(ensureShellProfile).toHaveBeenCalledWith('startup')
  })

  it('on macOS tries the shell profile again on the next install after a failure', async () => {
    const ensureShellProfile = vi.fn()
      .mockRejectedValueOnce(new Error('终端启动设置必须是单链接普通文件'))
      .mockResolvedValueOnce('added')
    const log = vi.fn()
    const access = createCliTerminalAccess({
      platform: 'darwin',
      executionMode: 'same-user',
      isManaged: () => true,
      ensureShellProfile,
      log,
    })
    const target = { provider: 'claude' as const, installation: npmInstall('/Users/ann/Library/Application Support/XingMangAI/Cli/npm') }

    await expect(access.prepare(target, 'install')).resolves.toBeUndefined()
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('warn', 'cli.shell-profile.failed', expect.any(String), expect.objectContaining({ error: '终端启动设置必须是单链接普通文件' })))
    await access.prepare(target, 'install')

    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'cli.shell-profile.checked', expect.any(String), expect.objectContaining({ outcome: 'added' })))
    expect(ensureShellProfile).toHaveBeenCalledTimes(2)
  })

  it('on macOS says in the log that a login shell it does not handle was left alone', async () => {
    const cases = [
      ['added', '已让新开的终端可以直接敲工具名'],
      ['present', '终端启动设置无需改动'],
      ['already-handled', '终端启动设置无需改动'],
      ['unsupported-shell', '登录 shell 不是 zsh、bash、fish，没改终端启动设置'],
    ] as const
    for (const [outcome, message] of cases) {
      const log = vi.fn()
      const access = createCliTerminalAccess({
        platform: 'darwin',
        executionMode: 'same-user',
        isManaged: () => true,
        ensureShellProfile: async () => outcome,
        log,
      })

      await access.prepare({ provider: 'claude', installation: npmInstall('/Users/ann/Library/Application Support/XingMangAI/Cli/npm') }, 'install')

      await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'cli.shell-profile.checked', message, { provider: 'claude', reason: 'install', outcome }))
    }
  })

  it('does nothing on release outside Linux', async () => {
    const ensureShellProfile = vi.fn(async () => 'added')
    const syncTerminalCommands = vi.fn(async () => ({ outcome: 'removed', skipped: [] }))
    for (const platform of ['win32', 'darwin'] as const) {
      const access = createCliTerminalAccess({ platform, executionMode: 'same-user', isManaged: () => true, ensureShellProfile, syncTerminalCommands })
      await access.release('claude')
      // The Linux hook is never used off Linux, even when one is passed.
      await access.prepare({ provider: 'claude', installation: npmInstall(binDirectory()) }, 'install')
    }
    expect(syncTerminalCommands).not.toHaveBeenCalled()
  })

  it('takes an uninstalled directory back out of PATH without waiting for it, and logs the outcome', async () => {
    let finish: (outcome: 'removed' | 'absent') => void = () => undefined
    const removeUserPath = vi.fn(() => new Promise<'removed' | 'absent'>((resolve) => { finish = resolve }))
    const log = vi.fn()
    const access = createCliTerminalAccess({
      platform: 'win32',
      executionMode: 'same-user',
      isManaged: () => false,
      removeUserPath,
      log,
    })

    access.forgetUserPath('grok', 'C:\\Users\\Ann\\.grok\\bin')

    await vi.waitFor(() => expect(removeUserPath).toHaveBeenCalledWith('C:\\Users\\Ann\\.grok\\bin'))
    expect(log).not.toHaveBeenCalled()
    finish('removed')
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'cli.user-path.removed', expect.any(String), { provider: 'grok', outcome: 'removed' }))
  })

  it('only logs a PATH removal that failed, however the remover failed', async () => {
    const failures = [
      vi.fn(async (): Promise<'removed'> => { throw new Error('Command failed: powershell.exe') }),
      vi.fn((): Promise<'removed'> => { throw new Error('Command failed: powershell.exe') }),
    ]
    for (const removeUserPath of failures) {
      const log = vi.fn()
      const access = createCliTerminalAccess({ platform: 'win32', executionMode: 'trusted-only', isManaged: () => false, removeUserPath, log })

      expect(() => access.forgetUserPath('grok', 'C:\\Users\\Ann\\.grok\\bin')).not.toThrow()
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith('warn', 'cli.user-path.remove-failed', expect.any(String), {
        provider: 'grok',
        error: 'Command failed: powershell.exe',
      }))
    }
  })

  it('never touches PATH outside Windows', async () => {
    const removeUserPath = vi.fn(async () => 'removed' as const)
    for (const platform of ['darwin', 'linux'] as const) {
      createCliTerminalAccess({ platform, executionMode: 'same-user', isManaged: () => false, removeUserPath })
        .forgetUserPath('grok', '/home/ann/.grok/bin')
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(removeUserPath).not.toHaveBeenCalled()
  })

  describe('on Linux', () => {
    function linuxAccess(overrides: Partial<Parameters<typeof createCliTerminalAccess>[0]> = {}) {
      const syncTerminalCommands = vi.fn(async (reason: string) => ({ outcome: reason === 'uninstall' ? 'removed' : 'added', skipped: [] as string[] }))
      const ensureShellProfile = vi.fn(async () => 'added')
      const ensureUserPath = vi.fn(async () => 'added' as const)
      const log = vi.fn()
      const access = createCliTerminalAccess({
        platform: 'linux',
        executionMode: 'same-user',
        isManaged: (installation) => installation.npmPrefix === '/home/ann/.local/share/XingMangAI/Cli/npm',
        syncTerminalCommands,
        ensureShellProfile,
        ensureUserPath,
        log,
        ...overrides,
      })
      return { access, syncTerminalCommands, ensureShellProfile, ensureUserPath, log }
    }
    const managed = { source: 'npm' as const, npmPrefix: '/home/ann/.local/share/XingMangAI/Cli/npm' }

    it('syncs after every install, touching no shim, PATH or macOS profile', async () => {
      const prefix = npmPrefixWithShims('claude')
      const { access, syncTerminalCommands, ensureShellProfile, ensureUserPath, log } = linuxAccess()

      await access.prepare({ provider: 'claude', installation: npmInstall(prefix) }, 'install')
      await access.prepare({ provider: 'codex', installation: managed }, 'install')

      // Each install may add a launcher, so a second one in the same session syncs again.
      await vi.waitFor(() => expect(syncTerminalCommands).toHaveBeenCalledTimes(2))
      expect(syncTerminalCommands).toHaveBeenNthCalledWith(1, 'install')
      expect(fs.existsSync(path.join(prefix, 'claude.ps1'))).toBe(true)
      expect(ensureShellProfile).not.toHaveBeenCalled()
      expect(ensureUserPath).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'cli.shell-profile.checked', '已让新开的终端可以直接敲工具名', expect.objectContaining({ provider: 'codex', reason: 'install', outcome: 'added' })))
    })

    it('at startup syncs once, and only when one of the installs is the app\'s own', async () => {
      const first = linuxAccess()
      await first.access.sweepOnce([
        { provider: 'claude', installation: npmInstall('/usr/local') },
        { provider: 'codex', installation: managed },
        { provider: 'gemini', installation: managed },
      ])
      await first.access.sweepOnce([{ provider: 'codex', installation: managed }])
      await vi.waitFor(() => expect(first.syncTerminalCommands).toHaveBeenCalledTimes(1))
      expect(first.syncTerminalCommands).toHaveBeenCalledWith('startup')

      const second = linuxAccess({ isManaged: () => { throw new Error('未找到有效的用户主目录') } })
      await second.access.sweepOnce([{ provider: 'codex', installation: npmInstall('/usr/local') }])
      await second.access.prepare({ provider: 'codex', installation: npmInstall('/usr/local') }, 'startup')
      expect(second.syncTerminalCommands).not.toHaveBeenCalled()
    })

    it('at startup also syncs for Grok, which never lives in the app\'s npm folder', async () => {
      const { access, syncTerminalCommands } = linuxAccess()
      const grok = { source: 'native' as const, npmPrefix: null }

      await access.sweepOnce([
        { provider: 'claude', installation: npmInstall('/usr/local') },
        { provider: 'grok', installation: grok },
      ])

      await vi.waitFor(() => expect(syncTerminalCommands).toHaveBeenCalledTimes(1))
      expect(syncTerminalCommands).toHaveBeenCalledWith('startup')
    })

    it('syncs again after an uninstall and logs that the lines came out', async () => {
      const { access, syncTerminalCommands, log } = linuxAccess()

      await access.release('codex')

      await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'cli.shell-profile.removed', expect.any(String), expect.objectContaining({ provider: 'codex', reason: 'uninstall', outcome: 'removed' })))
      expect(syncTerminalCommands).toHaveBeenCalledWith('uninstall')
    })

    it('runs one sync at a time so two installs never append to the same file together', async () => {
      let running = 0
      let overlapped = false
      const releases: Array<() => void> = []
      const syncTerminalCommands = vi.fn(async () => {
        running += 1
        if (running > 1) overlapped = true
        await new Promise<void>((resolve) => releases.push(resolve))
        running -= 1
        return { outcome: 'added', skipped: [] as string[] }
      })
      const { access } = linuxAccess({ syncTerminalCommands })

      await access.prepare({ provider: 'claude', installation: managed }, 'install')
      await access.release('codex')
      await vi.waitFor(() => expect(releases).toHaveLength(1))
      releases[0]()
      await vi.waitFor(() => expect(releases).toHaveLength(2))
      releases[1]()
      await vi.waitFor(() => expect(syncTerminalCommands).toHaveBeenCalledTimes(2))

      expect(overlapped).toBe(false)
    })

    it('logs skipped files and failures without failing the install, and tries again next time', async () => {
      const syncTerminalCommands = vi.fn()
        .mockResolvedValueOnce({ outcome: 'added', skipped: ['~/.bashrc'] })
        .mockRejectedValueOnce(new Error('终端启动器目录无效'))
        .mockResolvedValueOnce({ outcome: 'present', skipped: [] })
      const { access, log } = linuxAccess({ syncTerminalCommands })

      await expect(access.prepare({ provider: 'claude', installation: managed }, 'install')).resolves.toBeUndefined()
      await access.prepare({ provider: 'claude', installation: managed }, 'install')
      await access.prepare({ provider: 'claude', installation: managed }, 'install')

      await vi.waitFor(() => expect(syncTerminalCommands).toHaveBeenCalledTimes(3))
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith('info', 'cli.shell-profile.checked', '终端启动设置无需改动', expect.objectContaining({ outcome: 'present' })))
      expect(log).toHaveBeenCalledWith('warn', 'cli.shell-profile.skipped', expect.any(String), expect.objectContaining({ skipped: ['~/.bashrc'] }))
      expect(log).toHaveBeenCalledWith('warn', 'cli.shell-profile.failed', expect.any(String), expect.objectContaining({ error: '终端启动器目录无效' }))
    })
  })
})
