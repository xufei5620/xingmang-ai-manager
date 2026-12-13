import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { windowsSystemExecutable } from './command-runner'
import {
  buildClearProviderOverridesScript,
  buildFindProviderOverridesScript,
  clearProviderOverridesTimeoutMs,
  clearUserProviderOverrides,
  isDiagnosticFixKind,
  parseClearProviderOverridesOutput,
  parseFindProviderOverridesOutput,
  setAsideCodexDotenv,
  setAsideHomeProjectInstructions,
} from './diagnostic-fixes'
import { clearableEnvironmentOverrides } from './diagnostics'
import { splitConstrainedLanguageBranch } from './powershell-constrained-language.test-support'
import { windowsProxyPowerShellTimeoutMs } from './stale-proxy-environment'
import { readProjectInstructionsTemplate } from './project-instructions'

const temporary: string[] = []
function codexHome() {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-dotenv-'))
  temporary.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('diagnostic fix kinds', () => {
  it('accepts only the known fixes from the renderer', () => {
    expect(isDiagnosticFixKind('set-aside-codex-dotenv')).toBe(true)
    expect(isDiagnosticFixKind('clear-user-overrides')).toBe(true)
    expect(isDiagnosticFixKind('set-aside-home-agents-md')).toBe(true)
    for (const value of ['clear-user-proxy', '../.env', '../AGENTS.md', '', null, 1]) expect(isDiagnosticFixKind(value)).toBe(false)
  })
})

describe('setAsideCodexDotenv', () => {
  it('renames the Codex .env next to itself instead of deleting it', () => {
    const home = codexHome()
    fs.writeFileSync(path.join(home, '.env'), 'OPENAI_API_KEY=sk-other\n')
    const result = setAsideCodexDotenv(home, new Date(2026, 8, 30, 18, 5, 9))
    expect(result).toEqual({ kind: 'set-aside-codex-dotenv', fixed: 1, machineRemaining: false })
    expect(fs.existsSync(path.join(home, '.env'))).toBe(false)
    expect(fs.readFileSync(path.join(home, '.env.xingmang-20260930-180509.bak'), 'utf8')).toBe('OPENAI_API_KEY=sk-other\n')
  })

  it('never overwrites an earlier set-aside copy', () => {
    const home = codexHome()
    const now = new Date(2026, 8, 30, 18, 5, 9)
    fs.writeFileSync(path.join(home, '.env.xingmang-20260930-180509.bak'), 'first\n')
    fs.writeFileSync(path.join(home, '.env'), 'second\n')
    setAsideCodexDotenv(home, now)
    expect(fs.readFileSync(path.join(home, '.env.xingmang-20260930-180509.bak'), 'utf8')).toBe('first\n')
    expect(fs.readFileSync(path.join(home, '.env.xingmang-20260930-180509.bak.2'), 'utf8')).toBe('second\n')
  })

  it('reports nothing to do when the file is already gone', () => {
    expect(setAsideCodexDotenv(codexHome())).toEqual({ kind: 'set-aside-codex-dotenv', fixed: 0, machineRemaining: false })
  })

  it.runIf(process.platform !== 'win32')('refuses to move a hard-linked .env, which could redirect the rename', () => {
    const home = codexHome()
    const outside = path.join(codexHome(), 'secret')
    fs.writeFileSync(outside, 'x')
    fs.linkSync(outside, path.join(home, '.env'))
    expect(() => setAsideCodexDotenv(home)).toThrow()
    expect(fs.existsSync(path.join(home, '.env'))).toBe(true)
  })
})

describe('setAsideHomeProjectInstructions', () => {
  const template = readProjectInstructionsTemplate(
    path.join(__dirname, '..', 'bundled-catalog', 'project-instructions', 'AGENTS.zh-CN.md'),
  )

  it('renames the AGENTS.md this app left in the home folder instead of deleting it', () => {
    const home = codexHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), template, 'utf8')
    const result = setAsideHomeProjectInstructions(home, new Date(2026, 9, 6, 19, 30, 5))
    expect(result).toEqual({ kind: 'set-aside-home-agents-md', fixed: 1, machineRemaining: false })
    expect(fs.existsSync(path.join(home, 'AGENTS.md'))).toBe(false)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md.xingmang-20261006-193005.bak'), 'utf8')).toBe(template)
  })

  it('never overwrites an earlier set-aside copy', () => {
    const home = codexHome()
    const now = new Date(2026, 9, 6, 19, 30, 5)
    fs.writeFileSync(path.join(home, 'AGENTS.md.xingmang-20261006-193005.bak'), 'first\n')
    fs.writeFileSync(path.join(home, 'AGENTS.md'), template, 'utf8')
    setAsideHomeProjectInstructions(home, now)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md.xingmang-20261006-193005.bak'), 'utf8')).toBe('first\n')
    expect(fs.readFileSync(path.join(home, 'AGENTS.md.xingmang-20261006-193005.bak.2'), 'utf8')).toBe(template)
  })

  it('leaves a copy the customer edited since the check where it is, and says there is nothing to move', () => {
    const home = codexHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), `${template}- 我自己的规矩\n`, 'utf8')
    expect(setAsideHomeProjectInstructions(home)).toEqual({ kind: 'set-aside-home-agents-md', fixed: 0, machineRemaining: false })
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe(`${template}- 我自己的规矩\n`)
    expect(fs.readdirSync(home)).toEqual(['AGENTS.md'])
  })

  it('reports nothing to do when the file is already gone', () => {
    expect(setAsideHomeProjectInstructions(codexHome())).toEqual({ kind: 'set-aside-home-agents-md', fixed: 0, machineRemaining: false })
  })

  it.runIf(process.platform !== 'win32')('does not move a hard-linked copy, which could redirect the rename', () => {
    const home = codexHome()
    const outside = path.join(codexHome(), 'template.md')
    fs.writeFileSync(outside, template, 'utf8')
    fs.linkSync(outside, path.join(home, 'AGENTS.md'))
    expect(setAsideHomeProjectInstructions(home).fixed).toBe(0)
    expect(fs.existsSync(path.join(home, 'AGENTS.md'))).toBe(true)
  })
})

describe('clearable environment overrides', () => {
  const urls = { claude: 'https://relay.example', codex: 'https://relay.example/v1', gemini: 'https://relay.example', grok: 'https://relay.example/v1' }
  it('offers keys and foreign addresses but never the folders that hold the user\'s own config', () => {
    const env = {
      ANTHROPIC_BASE_URL: 'https://relay.example',
      ANTHROPIC_API_KEY: 'sk-x',
      OPENAI_BASE_URL: 'https://other.example/v1',
      CLAUDE_CONFIG_DIR: '/elsewhere/claude',
      GROK_HOME: '/elsewhere/grok',
    }
    expect(clearableEnvironmentOverrides(env, [urls], '/home/user')).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_BASE_URL'])
  })

  it('leaves an address alone when it points at any line that counts as the current account', () => {
    const direct = { claude: 'https://direct.example', codex: 'https://direct.example/v1', gemini: 'https://direct.example', grok: 'https://direct.example/v1' }
    const env = { ANTHROPIC_BASE_URL: 'https://relay.example', OPENAI_BASE_URL: 'https://direct.example/v1' }
    expect(clearableEnvironmentOverrides(env, [direct, urls], '/home/user')).toEqual([])
    expect(clearableEnvironmentOverrides(env, [direct], '/home/user')).toEqual(['ANTHROPIC_BASE_URL'])
    expect(clearableEnvironmentOverrides(env, [urls], '/home/user')).toEqual(['OPENAI_BASE_URL'])
    expect(clearableEnvironmentOverrides({ ...env, OPENAI_BASE_URL: 'https://other.example/v1' }, [direct, urls], '/home/user'))
      .toEqual(['OPENAI_BASE_URL'])
  })

  // Gemini CLI 下线（2026-10-14）：星芒不再管它的账号，它的变量也不再替客户删。
  it('no longer offers to clear the variables of the retired Gemini CLI', () => {
    const env = {
      GOOGLE_GEMINI_BASE_URL: 'https://other.example',
      GEMINI_API_KEY: 'sk-x',
      GOOGLE_GEMINI_API_KEY: 'sk-x',
      GEMINI_MODEL: 'gemini-other',
      GOOGLE_GENAI_API_VERSION: 'v1',
    }
    expect(clearableEnvironmentOverrides(env, [urls], '/home/user')).toEqual([])
  })
})

describe('clearUserProviderOverrides', () => {
  it('passes the names through the environment, not the script, and drops only user-only values from this process', async () => {
    const seen: Array<{ script: string; names: string | undefined; setx: string | undefined }> = []
    const processEnv: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-x', OPENAI_BASE_URL: 'https://machine.example' }
    const result = await clearUserProviderOverrides({
      names: ['ANTHROPIC_API_KEY', 'OPENAI_BASE_URL', 'PATH'],
      platform: 'win32',
      processEnv,
      run: async (script, env) => {
        seen.push({ script, names: env.XINGMANG_CLEAR_OVERRIDES, setx: env.XINGMANG_SETX_EXE })
        return 'cleared:ANTHROPIC_API_KEY;OPENAI_BASE_URL\nmachine:OPENAI_BASE_URL\n'
      },
    })
    expect(seen).toHaveLength(1)
    expect(seen[0].names).toBe('ANTHROPIC_API_KEY;OPENAI_BASE_URL')
    expect(seen[0].script).not.toContain('sk-')
    // Only the ConstrainedLanguage branch runs it, by System32's absolute path (I14).
    expect(seen[0].setx).toBe(windowsSystemExecutable('setx.exe'))
    expect(result).toEqual({ kind: 'clear-user-overrides', fixed: 2, machineRemaining: true })
    expect(processEnv).toEqual({ OPENAI_BASE_URL: 'https://machine.example' })
  })

  it('does not start PowerShell when nothing on the allow-list is left to clear', async () => {
    let ran = false
    const result = await clearUserProviderOverrides({ names: ['PATH', 'GEMINI_API_KEY', 'GROK_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_CODE_USE_VERTEX'], platform: 'win32', run: async () => { ran = true; return '' } })
    expect(ran).toBe(false)
    expect(result.fixed).toBe(0)
  })

  it('refuses outside Windows', async () => {
    await expect(clearUserProviderOverrides({ names: ['ANTHROPIC_API_KEY'], platform: 'darwin' })).rejects.toThrow('仅 Windows')
  })

  it('checks every name against the fixed allow-list inside the script as well', () => {
    const script = buildClearProviderOverridesScript()
    expect(script).toContain('$allowed = @(')
    expect(script).toContain('"ANTHROPIC_API_KEY"')
    expect(script).not.toContain('GEMINI')
    expect(script).not.toMatch(/GROK_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME|CLAUDE_CODE_USE_VERTEX/)
    const fullLanguage = splitConstrainedLanguageBranch(script).fullLanguage
    expect(fullLanguage.indexOf('if (-not ($allowed -contains $name)) { continue }')).toBeLessThan(fullLanguage.indexOf('$key.DeleteValue($name, $false)'))
  })

  // Every SetEnvironmentVariable(..., "User") waits on each top-level window in
  // turn for up to a second; one per setting ran past the 8 s the clean-up was
  // given, the same way the proxy clean-up did on a customer's desktop (#2277).
  it('deletes the user values directly and tells the windows once, after the loop', () => {
    const fullLanguage = splitConstrainedLanguageBranch(buildClearProviderOverridesScript()).fullLanguage
    expect(fullLanguage).toContain('[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)')
    expect(fullLanguage).toContain('$key.DeleteValue($name, $false)')
    expect(fullLanguage.match(/SetEnvironmentVariable\(/g)).toHaveLength(1)
    expect(fullLanguage).toContain('if ($cleared.Count -gt 0) { [Environment]::SetEnvironmentVariable("XINGMANG_ENVIRONMENT_REFRESH", $null, "User") }')
    expect(fullLanguage.indexOf('SetEnvironmentVariable(')).toBeGreaterThan(fullLanguage.indexOf('} finally {'))
    // The machine-wide copy is only looked at, through a key opened read-only.
    expect(fullLanguage).toContain('[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey("SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment")')
    expect(fullLanguage).not.toContain('$machineKey.DeleteValue')
    expect(fullLanguage).not.toContain('"Machine"')
  })

  // ANTHROPIC_AUTH_TOKEN and the like hold a key (I3): whether one is set is
  // asked through the value's kind, so the value is not even read into PowerShell.
  it('asks only whether each value is set, never for the value itself', () => {
    for (const script of [buildClearProviderOverridesScript(), buildFindProviderOverridesScript()]) {
      const fullLanguage = splitConstrainedLanguageBranch(script).fullLanguage
      expect(fullLanguage).toContain('$key.GetValueKind($name)')
      expect(fullLanguage).not.toMatch(/\.GetValue\(|GetEnvironmentVariable/)
      expect(fullLanguage).toContain('[Microsoft.Win32.RegistryValueKind]::String')
      expect(fullLanguage).toContain('[Microsoft.Win32.RegistryValueKind]::ExpandString')
    }
  })

  it('gives the clean-up more time than the check page gives a read', () => {
    expect(clearProviderOverridesTimeoutMs).toBeGreaterThanOrEqual(20_000)
    expect(windowsProxyPowerShellTimeoutMs).toBeLessThan(clearProviderOverridesTimeoutMs)
  })

  it('runs the clean-up with the longer time limit', async () => {
    const timeouts: Array<number | undefined> = []
    await clearUserProviderOverrides({
      names: ['ANTHROPIC_API_KEY'],
      platform: 'win32',
      processEnv: {},
      run: async (_script, _env, timeoutMs) => {
        timeouts.push(timeoutMs)
        return 'cleared:ANTHROPIC_API_KEY\nmachine:\n'
      },
    })
    expect(timeouts).toEqual([clearProviderOverridesTimeoutMs])
  })

  it('rejects output it cannot read and ignores names outside the allow-list', () => {
    expect(() => parseClearProviderOverridesOutput('')).toThrow('无法确认')
    expect(parseClearProviderOverridesOutput('cleared:PATH;anthropic_api_key;gemini_api_key\nmachine:\n')).toEqual({ cleared: ['ANTHROPIC_API_KEY'], machine: [] })
  })
})

describe('clearUserProviderOverrides after the clean-up fails', () => {
  // The values are deleted before the windows are told: a broadcast that runs
  // past the limit gets the process killed after the work is done.
  function failingClear(after: { user: string[]; machine: string[] } | Error) {
    const calls: Array<{ script: string; env: NodeJS.ProcessEnv; timeoutMs?: number }> = []
    const failure = Object.assign(new Error('Command failed: powershell.exe'), { killed: true, signal: 'SIGTERM' })
    const run = async (script: string, env: NodeJS.ProcessEnv, timeoutMs?: number) => {
      calls.push({ script, env, timeoutMs })
      if (script === buildClearProviderOverridesScript()) throw failure
      if (after instanceof Error) throw after
      return `user:${after.user.join(';')}\nmachine:${after.machine.join(';')}\n`
    }
    return { run, calls, failure }
  }

  it('looks again at which settings are still there and reports the rest as deleted', async () => {
    const { run, calls } = failingClear({ user: [], machine: [] })
    const processEnv: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-x', openai_base_url: 'https://other.example/v1', PATH: 'x' }
    const result = await clearUserProviderOverrides({ names: ['ANTHROPIC_API_KEY', 'OPENAI_BASE_URL'], platform: 'win32', run, processEnv })
    expect(result).toEqual({ kind: 'clear-user-overrides', fixed: 2, machineRemaining: false })
    expect(processEnv).toEqual({ PATH: 'x' })
    expect(calls).toHaveLength(2)
    expect(calls[1].script).toBe(buildFindProviderOverridesScript())
    expect(calls[1].env.XINGMANG_FIND_OVERRIDES).toBe('ANTHROPIC_API_KEY;OPENAI_BASE_URL')
    expect(calls[1].timeoutMs).toBe(clearProviderOverridesTimeoutMs)
  })

  it('keeps the original failure when a setting is still there', async () => {
    const { run, failure } = failingClear({ user: ['ANTHROPIC_API_KEY'], machine: [] })
    const processEnv: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-x' }
    await expect(clearUserProviderOverrides({ names: ['ANTHROPIC_API_KEY'], platform: 'win32', run, processEnv })).rejects.toBe(failure)
    expect(processEnv).toEqual({ ANTHROPIC_API_KEY: 'sk-x' })
  })

  it('updates this process for what did go and still fails for what did not', async () => {
    const { run, failure } = failingClear({ user: ['OPENAI_BASE_URL'], machine: [] })
    const processEnv: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-x', OPENAI_BASE_URL: 'https://other.example/v1' }
    await expect(clearUserProviderOverrides({ names: ['ANTHROPIC_API_KEY', 'OPENAI_BASE_URL'], platform: 'win32', run, processEnv })).rejects.toBe(failure)
    expect(processEnv).toEqual({ OPENAI_BASE_URL: 'https://other.example/v1' })
  })

  it('leaves this process alone for a setting the whole computer still has, and says so', async () => {
    const { run } = failingClear({ user: [], machine: ['OPENAI_BASE_URL'] })
    const processEnv: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-x', OPENAI_BASE_URL: 'https://machine.example/v1' }
    const result = await clearUserProviderOverrides({ names: ['ANTHROPIC_API_KEY', 'OPENAI_BASE_URL'], platform: 'win32', run, processEnv })
    expect(result).toEqual({ kind: 'clear-user-overrides', fixed: 2, machineRemaining: true })
    expect(processEnv).toEqual({ OPENAI_BASE_URL: 'https://machine.example/v1' })
  })

  it('keeps the original failure when it cannot look again', async () => {
    const { run, failure } = failingClear(new Error('read failed'))
    const processEnv: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-x' }
    await expect(clearUserProviderOverrides({ names: ['ANTHROPIC_API_KEY'], platform: 'win32', run, processEnv })).rejects.toBe(failure)
    expect(processEnv).toEqual({ ANTHROPIC_API_KEY: 'sk-x' })
  })

  it('keeps the original failure when the second look answers something it cannot read', async () => {
    const failure = new Error('Command failed: powershell.exe')
    const run = async (script: string) => {
      if (script === buildClearProviderOverridesScript()) throw failure
      return 'Access denied'
    }
    await expect(clearUserProviderOverrides({ names: ['ANTHROPIC_API_KEY'], platform: 'win32', run, processEnv: {} })).rejects.toBe(failure)
  })
})

describe('buildFindProviderOverridesScript', () => {
  it('takes the names from the environment and checks them against the fixed allow-list', () => {
    const script = buildFindProviderOverridesScript()
    expect(script).not.toContain('XINGMANG_CLEAR_OVERRIDES')
    expect(script).toContain('"ANTHROPIC_API_KEY"')
    expect(script).not.toContain('GEMINI')
    expect(script).not.toMatch(/GROK_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME|CLAUDE_CODE_USE_VERTEX/)
    for (const part of [splitConstrainedLanguageBranch(script).branch, splitConstrainedLanguageBranch(script).fullLanguage]) {
      expect(part).toContain('foreach ($name in ($env:XINGMANG_FIND_OVERRIDES -split ";")) {')
      expect(part).toContain('if (-not ($allowed -contains $name)) { continue }')
    }
  })

  it('changes nothing and tells no window, in either language mode', () => {
    const script = buildFindProviderOverridesScript()
    expect(script).not.toMatch(/DeleteValue|SetValue|SetEnvironmentVariable|Remove-ItemProperty|New-ItemProperty|Set-ItemProperty|SETX/)
    // Both keys are opened read-only.
    expect(script).toContain('[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment")')
    expect(script).not.toContain('$true)')
  })

  it('prints names only, in both language modes', () => {
    const { branch, fullLanguage } = splitConstrainedLanguageBranch(buildFindProviderOverridesScript())
    for (const part of [branch, fullLanguage]) {
      const printed = part.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('"'))
      expect(printed).toEqual(['"user:" + ($user -join ";")', '"machine:" + ($machine -join ";")'])
    }
  })

  it('rejects output it cannot read and ignores names outside the allow-list', () => {
    expect(() => parseFindProviderOverridesOutput('')).toThrow('无法确认')
    expect(() => parseFindProviderOverridesOutput('user:ANTHROPIC_API_KEY\n')).toThrow('无法确认')
    expect(parseFindProviderOverridesOutput('user:PATH;anthropic_api_key;gemini_api_key\r\nmachine:OPENAI_BASE_URL\r\n'))
      .toEqual({ user: ['ANTHROPIC_API_KEY'], machine: ['OPENAI_BASE_URL'] })
  })
})
