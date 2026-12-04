import { describe, expect, it } from 'vitest'
import { antigravityGatewayVariableNames, buildAntigravityGatewayEnvironment } from './antigravity-gateway'
import {
  announceWindowsAntigravityEnvironment,
  antigravityEnvironmentAnnounceTimeoutMs,
  antigravityEnvironmentClearVariable,
  antigravityEnvironmentValueVariable,
  buildAnnounceWindowsAntigravityEnvironmentScript,
  buildClearWindowsAntigravityEnvironmentScript,
  buildReadWindowsAntigravityEnvironmentScript,
  buildWriteWindowsAntigravityEnvironmentScript,
  clearWindowsAntigravityEnvironment,
  isAntigravityEnvironmentCleared,
  isAntigravityEnvironmentWritten,
  parseAnnounceAntigravityEnvironmentOutput,
  parseClearAntigravityEnvironmentOutput,
  parseReadAntigravityEnvironmentOutput,
  parseWriteAntigravityEnvironmentOutput,
  readWindowsAntigravityEnvironment,
  writeWindowsAntigravityEnvironment,
  type PowerShellRunner,
} from './antigravity-windows-environment'
import { splitConstrainedLanguageBranch } from './powershell-constrained-language.test-support'

const key = 'sk-0123456789abcdefABCDEF'
const environment = buildAntigravityGatewayEnvironment({
  baseUrl: 'https://xm.solov.cc',
  apiKey: key,
  models: ['gemini-3.8-flash', 'gemini-4-argon-high'],
})

// What execFile rejects with when the timeout ends PowerShell: the whole command
// line as the message, nothing on stderr (12-04, yoyo's machine, after install).
function killedByTimeout(): Error {
  return Object.assign(new Error('Command failed: C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -Command $ErrorActionPreference = "Stop"'), {
    killed: true, signal: 'SIGTERM', code: null, stderr: '',
  })
}

function storedAnswer(values: Record<string, string>): string {
  return `${JSON.stringify(values)}\r\n`
}

/** The write or clean-up script fails as given; the read script answers with what is stored. */
function failingThenReading(failure: () => Promise<string>, stored: () => Promise<string>): { run: PowerShellRunner, scripts: string[] } {
  const scripts: string[] = []
  return {
    scripts,
    run: async (script) => {
      scripts.push(script)
      return script === buildReadWindowsAntigravityEnvironmentScript() ? stored() : failure()
    },
  }
}

describe('the Windows Antigravity environment scripts', () => {
  const write = buildWriteWindowsAntigravityEnvironmentScript()
  const read = buildReadWindowsAntigravityEnvironmentScript()
  const clear = buildClearWindowsAntigravityEnvironmentScript()
  const announce = buildAnnounceWindowsAntigravityEnvironmentScript()

  it('take every value from the child environment and carry none in the script text', () => {
    for (const name of antigravityGatewayVariableNames) {
      expect(write).toContain(`$env:${antigravityEnvironmentValueVariable(name)}`)
      expect(clear).toContain(`$env:${antigravityEnvironmentClearVariable(name)}`)
    }
    for (const value of Object.values(environment)) {
      expect(write).not.toContain(value)
      expect(read).not.toContain(value)
      expect(clear).not.toContain(value)
    }
  })

  it('announce a change without naming, reading or writing any gateway variable', () => {
    expect(announce).not.toMatch(/AGY_/)
    const parts = splitConstrainedLanguageBranch(announce)
    expect(parts.branch).toContain('$null = & $env:XINGMANG_SETX_EXE --% XINGMANG_ENVIRONMENT_REFRESH ""')
    expect(parts.branch).not.toMatch(/New-ItemProperty|Set-ItemProperty|New-Item\b/)
    expect(parts.fullLanguage).toContain('[Environment]::SetEnvironmentVariable("XINGMANG_ENVIRONMENT_REFRESH", $null, "User")')
    expect(parts.fullLanguage).not.toMatch(/SetValue|DeleteValue|CreateSubKey|OpenSubKey/)
    for (const part of [parts.branch, parts.fullLanguage]) expect(part.trimEnd().endsWith('"announced"')).toBe(true)
  })

  it('name only the four gateway variables, every way', () => {
    for (const script of [write, read, clear]) {
      const names = [...new Set(script.match(/'AGY_[A-Z_]+'/g) ?? [])]
      expect(names.sort()).toEqual(antigravityGatewayVariableNames.map((name) => `'${name}'`).sort())
    }
  })

  it('write only the current user and store plain strings', () => {
    expect(write).not.toMatch(/HKLM|LocalMachine|"Machine"/)
    expect(write).toContain('[Microsoft.Win32.RegistryValueKind]::String')
    expect(splitConstrainedLanguageBranch(write).branch).toContain('-PropertyType String -Force')
  })

  it('tell the system only after a change, in both language modes', () => {
    const parts = splitConstrainedLanguageBranch(write)
    for (const part of [parts.branch, parts.fullLanguage]) {
      const unchanged = part.indexOf('if (-not $changed) { "unchanged"; return }')
      expect(unchanged).toBeGreaterThan(0)
      const broadcast = Math.max(part.indexOf('XINGMANG_SETX_EXE'), part.indexOf('XINGMANG_ENVIRONMENT_REFRESH'))
      expect(broadcast).toBeGreaterThan(unchanged)
      expect(part.trimEnd().endsWith('"written"')).toBe(true)
    }
  })

  it('refuse to run with a missing value instead of writing an empty one', () => {
    const parts = splitConstrainedLanguageBranch(write)
    for (const part of [parts.branch, parts.fullLanguage]) {
      expect(part).toContain("foreach ($value in $values) { if (-not $value) { throw 'Missing value' } }")
    }
  })

  it('remove only values that still are exactly what was read, from the current user, in both language modes', () => {
    expect(clear).not.toMatch(/HKLM|LocalMachine|"Machine"/)
    const parts = splitConstrainedLanguageBranch(clear)
    expect(parts.branch).toContain("if ((Read-XingmangEnvironmentValue 'HKCU:\\Environment' $names[$i]) -cne $expected[$i]) { continue }")
    expect(parts.branch.indexOf('-cne $expected[$i]')).toBeLessThan(parts.branch.indexOf("Remove-ItemProperty -LiteralPath 'HKCU:\\Environment' -Name $names[$i]"))
    expect(parts.fullLanguage).toContain('if (-not (($current -is [string]) -and ($current -ceq $expected[$i]))) { continue }')
    expect(parts.fullLanguage.indexOf('-ceq $expected[$i]')).toBeLessThan(parts.fullLanguage.indexOf('$key.DeleteValue($names[$i], $false)'))
    expect(parts.fullLanguage).toContain('[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)')
    for (const part of [parts.branch, parts.fullLanguage]) {
      expect(part).toContain("foreach ($value in $expected) { if (-not $value) { throw 'Missing value' } }")
      const unchanged = part.indexOf('if (-not $changed) { "unchanged"; return }')
      expect(unchanged).toBeGreaterThan(0)
      expect(Math.max(part.indexOf('XINGMANG_SETX_EXE'), part.indexOf('XINGMANG_ENVIRONMENT_REFRESH'))).toBeGreaterThan(unchanged)
      expect(part.trimEnd().endsWith('"removed"')).toBe(true)
    }
  })
})

describe('parseClearAntigravityEnvironmentOutput', () => {
  it('reads the last word the script printed and refuses anything else', () => {
    expect(parseClearAntigravityEnvironmentOutput('noise\r\nremoved\r\n')).toBe('removed')
    expect(parseClearAntigravityEnvironmentOutput('unchanged')).toBe('unchanged')
    expect(() => parseClearAntigravityEnvironmentOutput('')).toThrow('无法确认 Antigravity 的连接设置是否已撤除，请重试')
    expect(() => parseClearAntigravityEnvironmentOutput('written')).toThrow()
  })
})

describe('clearWindowsAntigravityEnvironment', () => {
  it('hands what was read and setx to the script through its environment', async () => {
    let seen: NodeJS.ProcessEnv = {}
    let script = ''
    const outcome = await clearWindowsAntigravityEnvironment(environment, {
      platform: 'win32',
      run: async (text, env) => {
        script = text
        seen = env
        return 'removed\r\n'
      },
    })
    expect(outcome).toBe('removed')
    expect(script).toBe(buildClearWindowsAntigravityEnvironmentScript())
    for (const name of antigravityGatewayVariableNames) {
      expect(seen[antigravityEnvironmentClearVariable(name)]).toBe(environment[name])
      expect(seen[antigravityEnvironmentValueVariable(name)]).toBeUndefined()
    }
    expect(seen.XINGMANG_SETX_EXE).toMatch(/setx\.exe$/i)
  })

  it('removes nothing when what was read is not all four, or spans lines', async () => {
    let ran = false
    const run = async () => {
      ran = true
      return 'removed'
    }
    const { AGY_LLM_GATEWAY_MODELS: _models, ...three } = environment
    await expect(clearWindowsAntigravityEnvironment(three, { platform: 'win32', run })).rejects.toThrow('Antigravity 的连接设置不完整，未作任何修改')
    await expect(clearWindowsAntigravityEnvironment({ ...environment, AGY_LLM_GATEWAY_API_KEY: 'sk-a\nB=1' }, { platform: 'win32', run })).rejects.toThrow('Antigravity 的连接设置不完整')
    expect(ran).toBe(false)
  })

  it('runs only on Windows', async () => {
    await expect(clearWindowsAntigravityEnvironment(environment, { platform: 'darwin', run: async () => 'removed' })).rejects.toThrow('当前系统不支持此项设置')
  })

  it('counts the settings as removed when the script was stopped after removing them, and says the notice did not finish', async () => {
    const failure = killedByTimeout()
    const unannounced: unknown[] = []
    const { run, scripts } = failingThenReading(() => Promise.reject(failure), async () => storedAnswer({ AGY_LLM_GATEWAY_HEADERS: 'X-Team: a' }))
    await expect(clearWindowsAntigravityEnvironment(environment, { platform: 'win32', run, unannounced: (error) => unannounced.push(error) })).resolves.toBe('removed')
    expect(scripts).toEqual([buildClearWindowsAntigravityEnvironmentScript(), buildReadWindowsAntigravityEnvironmentScript()])
    expect(unannounced).toEqual([failure])
  })

  it('counts a value the user changed meanwhile as not one of ours to remove', async () => {
    const { run } = failingThenReading(() => Promise.reject(killedByTimeout()), async () => storedAnswer({ AGY_LLM_GATEWAY_MODELS: 'my-own-model' }))
    await expect(clearWindowsAntigravityEnvironment(environment, { platform: 'win32', run })).resolves.toBe('removed')
  })

  it('reports the failure in Chinese, without the command line, when a value it was to remove is still there', async () => {
    const failure = killedByTimeout()
    const unannounced: unknown[] = []
    const { run } = failingThenReading(() => Promise.reject(failure), async () => storedAnswer({ AGY_LLM_GATEWAY_URL: environment.AGY_LLM_GATEWAY_URL }))
    const rejection = clearWindowsAntigravityEnvironment(environment, { platform: 'win32', run, unannounced: (error) => unannounced.push(error) })
    await expect(rejection).rejects.toThrow(/^无法确认 Antigravity 的连接设置是否已撤除，请重试$/)
    await expect(rejection).rejects.toHaveProperty('cause', failure)
    expect(unannounced).toEqual([])
  })
})

describe('parseWriteAntigravityEnvironmentOutput', () => {
  it('reads the last word the script printed', () => {
    expect(parseWriteAntigravityEnvironmentOutput('noise\r\nwritten\r\n')).toBe('written')
    expect(parseWriteAntigravityEnvironmentOutput('unchanged')).toBe('unchanged')
  })

  it('refuses anything else', () => {
    expect(() => parseWriteAntigravityEnvironmentOutput('')).toThrow('无法确认 Antigravity 的连接设置是否已写入，请重试')
    expect(() => parseWriteAntigravityEnvironmentOutput('written\nsomething else')).toThrow()
  })
})

describe('parseReadAntigravityEnvironmentOutput', () => {
  it('keeps the four names whatever their case and only string values', () => {
    expect(parseReadAntigravityEnvironmentOutput('{"agy_llm_gateway_url":"https://xm.solov.cc","AGY_LLM_GATEWAY_MODELS":"a,b","AGY_LLM_GATEWAY_API_KEY":1,"PATH":"C:\\\\x"}'))
      .toEqual({ AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc', AGY_LLM_GATEWAY_MODELS: 'a,b' })
  })

  it('reads an empty answer as nothing set', () => {
    expect(parseReadAntigravityEnvironmentOutput('{}\r\n')).toEqual({})
  })

  it.each(['', 'not json', '[]', 'null'])('refuses %j', (stdout) => {
    expect(() => parseReadAntigravityEnvironmentOutput(stdout)).toThrow('无法读取 Antigravity 的设置')
  })
})

describe('writeWindowsAntigravityEnvironment', () => {
  it('hands the values and setx to the script through its environment', async () => {
    let seen: NodeJS.ProcessEnv = {}
    let script = ''
    const outcome = await writeWindowsAntigravityEnvironment(environment, {
      platform: 'win32',
      run: async (text, env) => {
        script = text
        seen = env
        return 'written\r\n'
      },
    })
    expect(outcome).toBe('written')
    expect(script).toBe(buildWriteWindowsAntigravityEnvironmentScript())
    for (const name of antigravityGatewayVariableNames) {
      expect(seen[antigravityEnvironmentValueVariable(name)]).toBe(environment[name])
    }
    expect(seen.XINGMANG_SETX_EXE).toMatch(/setx\.exe$/i)
  })

  it('writes nothing when a value is missing or spans lines', async () => {
    let ran = false
    const run = async () => {
      ran = true
      return 'written'
    }
    await expect(writeWindowsAntigravityEnvironment({ ...environment, AGY_LLM_GATEWAY_MODELS: '' }, { platform: 'win32', run }))
      .rejects.toThrow('Antigravity 的连接设置不完整，未作任何修改')
    await expect(writeWindowsAntigravityEnvironment({ ...environment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc\r\nX=1' }, { platform: 'win32', run }))
      .rejects.toThrow('Antigravity 的连接设置不完整')
    expect(ran).toBe(false)
  })

  it('runs only on Windows', async () => {
    await expect(writeWindowsAntigravityEnvironment(environment, { platform: 'darwin', run: async () => 'written' }))
      .rejects.toThrow('当前系统不支持此项设置')
  })

  it('counts the settings as written when the script was stopped after writing them, and says the notice did not finish', async () => {
    // 12-04 yoyo 真机：通知窗口拖过 20 秒被掐断，报错弹了一整屏命令，卡片上却已是「当前账号」。
    const failure = killedByTimeout()
    const unannounced: unknown[] = []
    const { run, scripts } = failingThenReading(() => Promise.reject(failure), async () => storedAnswer({ ...environment, AGY_LLM_GATEWAY_HEADERS: 'X-Team: a' }))
    await expect(writeWindowsAntigravityEnvironment(environment, { platform: 'win32', run, unannounced: (error) => unannounced.push(error) })).resolves.toBe('written')
    expect(scripts).toEqual([buildWriteWindowsAntigravityEnvironmentScript(), buildReadWindowsAntigravityEnvironmentScript()])
    expect(unannounced).toEqual([failure])
  })

  it('also reads back after an answer it does not recognize', async () => {
    const unannounced: unknown[] = []
    const { run } = failingThenReading(async () => 'something else', async () => storedAnswer(environment))
    await expect(writeWindowsAntigravityEnvironment(environment, { platform: 'win32', run, unannounced: (error) => unannounced.push(error) })).resolves.toBe('written')
    expect(unannounced).toHaveLength(1)
  })

  it.each([
    ['not all four were written', async () => storedAnswer({ ...environment, AGY_LLM_GATEWAY_API_KEY: 'sk-the-previous-account-key' })],
    ['a value differs only in case', async () => storedAnswer({ ...environment, AGY_LLM_GATEWAY_MODELS: environment.AGY_LLM_GATEWAY_MODELS.toUpperCase() })],
    ['nothing is stored', async () => storedAnswer({})],
    ['the read fails too', () => Promise.reject(killedByTimeout())],
    ['the read answers nonsense', async () => 'not json'],
  ])('reports the failure in Chinese, without the command line, when %s', async (_case, stored) => {
    const failure = killedByTimeout()
    const unannounced: unknown[] = []
    const { run } = failingThenReading(() => Promise.reject(failure), stored)
    const rejection = writeWindowsAntigravityEnvironment(environment, { platform: 'win32', run, unannounced: (error) => unannounced.push(error) })
    await expect(rejection).rejects.toThrow(/^无法确认 Antigravity 的连接设置是否已写入，请重试$/)
    await expect(rejection).rejects.toHaveProperty('cause', failure)
    expect(unannounced).toEqual([])
  })
})

describe('isAntigravityEnvironmentWritten and isAntigravityEnvironmentCleared', () => {
  it('want all four exactly as written, and none of the four still as read', () => {
    expect(isAntigravityEnvironmentWritten(environment, environment)).toBe(true)
    expect(isAntigravityEnvironmentWritten({ ...environment, AGY_LLM_GATEWAY_URL: 'https://XM.solov.cc' }, environment)).toBe(false)
    const { AGY_LLM_GATEWAY_WIRE_PROTOCOL: _protocol, ...three } = environment
    expect(isAntigravityEnvironmentWritten(three, environment)).toBe(false)
    expect(isAntigravityEnvironmentCleared({}, environment)).toBe(true)
    expect(isAntigravityEnvironmentCleared({ AGY_LLM_GATEWAY_MODELS: 'my-own-model' }, environment)).toBe(true)
    expect(isAntigravityEnvironmentCleared({ AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai' }, environment)).toBe(false)
  })
})

describe('announceWindowsAntigravityEnvironment', () => {
  it('runs the announcement with setx and its own longer time limit, and wants its answer', async () => {
    const calls: Array<{ script: string, env: NodeJS.ProcessEnv, timeoutMs?: number }> = []
    await announceWindowsAntigravityEnvironment({
      platform: 'win32',
      run: async (script, env, timeoutMs) => {
        calls.push({ script, env, timeoutMs })
        return 'announced\r\n'
      },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].script).toBe(buildAnnounceWindowsAntigravityEnvironmentScript())
    expect(calls[0].env.XINGMANG_SETX_EXE).toMatch(/setx\.exe$/i)
    expect(calls[0].timeoutMs).toBe(antigravityEnvironmentAnnounceTimeoutMs)
    expect(antigravityEnvironmentAnnounceTimeoutMs).toBeGreaterThan(60_000)
    for (const name of antigravityGatewayVariableNames) expect(calls[0].env[antigravityEnvironmentValueVariable(name)]).toBeUndefined()
  })

  it('refuses another answer, and runs only on Windows', async () => {
    expect(() => parseAnnounceAntigravityEnvironmentOutput('written')).toThrow()
    await expect(announceWindowsAntigravityEnvironment({ platform: 'win32', run: async () => '' })).rejects.toThrow()
    await expect(announceWindowsAntigravityEnvironment({ platform: 'darwin', run: async () => 'announced' })).rejects.toThrow('当前系统不支持此项设置')
  })
})

describe('readWindowsAntigravityEnvironment', () => {
  it('runs the read script and parses its answer', async () => {
    let script = ''
    const values = await readWindowsAntigravityEnvironment({
      platform: 'win32',
      run: async (text) => {
        script = text
        return '{"AGY_LLM_GATEWAY_WIRE_PROTOCOL":"genai"}'
      },
    })
    expect(script).toBe(buildReadWindowsAntigravityEnvironmentScript())
    expect(values).toEqual({ AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai' })
  })

  it('says it could not read the settings, in Chinese, when PowerShell fails', async () => {
    const failure = killedByTimeout()
    const rejection = readWindowsAntigravityEnvironment({ platform: 'win32', run: () => Promise.reject(failure) })
    await expect(rejection).rejects.toThrow(/^无法读取 Antigravity 的设置$/)
    await expect(rejection).rejects.toHaveProperty('cause', failure)
  })
})
