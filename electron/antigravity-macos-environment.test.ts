import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as localData from './safe-local-data'
import {
  antigravityGatewayVariableNames,
  buildAntigravityGatewayEnvironment,
  type AntigravityGatewayEnvironment,
} from './antigravity-gateway'
import {
  antigravityShellProfileMarker,
  buildAntigravityFishProfile,
  buildAntigravityShellProfileBlock,
  clearMacosAntigravityEnvironment,
  ensureMacosAntigravityShellProfile,
  parseAntigravityPosixSettingsFile,
  planAntigravityShellProfileAppend,
  readMacosAntigravityEnvironment,
} from './antigravity-macos-environment'

const key = 'sk-0123456789abcdefABCDEF'
const environment = buildAntigravityGatewayEnvironment({
  baseUrl: 'https://xm.solov.cc',
  apiKey: key,
  models: ['gemini-4-neon', 'gemini-4-carbon'],
})

// 0.2.25、0.2.26 写下的那几样，原样抄下来当夹具：这个版本只读、只撤它们，不再写。
const legacyHeader = '# 星芒AI管理工具写的 Antigravity 中转设置，每次在星芒里保存都会整份换掉，请不要手改。'
const legacySettingsWords = '$HOME/Library/Application Support/XingMangAI/Antigravity'

function legacyPosixFile(value: AntigravityGatewayEnvironment): string {
  return [legacyHeader, ...antigravityGatewayVariableNames.map((name) => `export ${name}='${value[name]}'`), ''].join('\n')
}

function legacyFishFile(value: AntigravityGatewayEnvironment): string {
  return [legacyHeader, ...antigravityGatewayVariableNames.map((name) => `set -gx ${name} '${value[name]}'`), ''].join('\n')
}

function legacyShellProfileBlock(): string {
  return [
    antigravityShellProfileMarker,
    '# 星芒AI管理工具加的：让新开的终端能直接敲 agy，并用星芒设好的中转。不想要可以连同上下两行标记一起删掉。',
    'case ":$PATH:" in',
    '  *":$HOME/.local/bin:"*) ;;',
    '  *) export PATH="$PATH:$HOME/.local/bin" ;;',
    'esac',
    `if [ -r "${legacySettingsWords}/gateway.sh" ]; then`,
    `  . "${legacySettingsWords}/gateway.sh"`,
    'fi',
    '# <<< xingmang-ai-manager antigravity <<<',
    '',
  ].join('\n')
}

const temporaryDirectories: string[] = []

function homeDirectory(): string {
  // macOS puts the temp directory behind /var -> /private/var, which the
  // reparse-point guard would (rightly) refuse.
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-env-')))
  temporaryDirectories.push(directory)
  return directory
}

function settingsPath(home: string, name: 'gateway.sh' | 'gateway.fish'): string {
  return path.join(home, 'Library', 'Application Support', 'XingMangAI', 'Antigravity', name)
}

/** Lays down what an older version left: both settings files for the user alone, and its block in ~/.zprofile. */
function writeLegacy(home: string, value: AntigravityGatewayEnvironment = environment): void {
  fs.mkdirSync(path.dirname(settingsPath(home, 'gateway.sh')), { recursive: true })
  fs.writeFileSync(settingsPath(home, 'gateway.sh'), legacyPosixFile(value), { mode: 0o600 })
  fs.writeFileSync(settingsPath(home, 'gateway.fish'), legacyFishFile(value), { mode: 0o600 })
}

function fishProfilePath(home: string): string {
  return path.join(home, '.config', 'fish', 'conf.d', 'xingmang-ai-manager-antigravity.fish')
}

function count(text: string, part: string): number {
  return text.split(part).length - 1
}

/** The system copy of the shell, else one from Homebrew (where fish usually comes from), or null. */
function findShell(name: string): string | null {
  return ['/bin', '/usr/bin', '/opt/homebrew/bin', '/usr/local/bin']
    .map((directory) => path.join(directory, name))
    .find((candidate) => fs.existsSync(candidate)) ?? null
}

// 每次都传 env: {}：不传就读这台机器自己的 XDG_CONFIG_HOME（GitHub 的 Linux 机器上设了），
// 既找错 fish 文件夹，也可能写进开发者真的 fish 设置。
function ensure(home: string, loginShell: string | null, skipped?: (displayPath: string, error: unknown) => void) {
  return ensureMacosAntigravityShellProfile({ platform: 'darwin', homeDirectory: home, loginShell, env: {}, skipped })
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('parseAntigravityPosixSettingsFile', () => {
  it('reads the old fish file on its own after an interruption, without combining unrelated scripts', async () => {
    const read = vi.spyOn(localData, 'readSafeUtf8File').mockImplementation(async (file) =>
      file.endsWith('/gateway.fish') ? legacyFishFile(environment) : null)
    try {
      const options = { platform: 'darwin', homeDirectory: '/Users/example' } as const
      expect(await readMacosAntigravityEnvironment(options)).toEqual(environment)
      read.mockImplementation(async (file) => file.endsWith('/gateway.fish')
        ? legacyFishFile(environment).replace(/^set -gx AGY_LLM_GATEWAY_URL .*$/m, '')
        : `export AGY_LLM_GATEWAY_URL='${environment.AGY_LLM_GATEWAY_URL}'`)
      await expect(readMacosAntigravityEnvironment(options)).rejects.toThrow('Antigravity')
    } finally {
      read.mockRestore()
    }
  })

  it('reads back the settings file an older version wrote, and only lines in that shape', () => {
    expect(parseAntigravityPosixSettingsFile(legacyPosixFile(environment))).toEqual(environment)
    expect(parseAntigravityPosixSettingsFile([
      "export AGY_LLM_GATEWAY_URL='https://xm.solov.cc'",
      "export AGY_LLM_GATEWAY_HEADERS='X-Team: a'",
      "export PATH='/tmp'",
      "  export AGY_LLM_GATEWAY_MODELS='a'",
      'export AGY_LLM_GATEWAY_API_KEY=$(whoami)',
    ].join('\r\n'))).toEqual({ AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' })
    expect(parseAntigravityPosixSettingsFile('')).toEqual({})
  })
})

describe('the Antigravity startup file block', () => {
  it('puts agy\'s folder last on PATH, once, and carries no gateway settings', () => {
    const block = buildAntigravityShellProfileBlock()
    expect(block.startsWith(`${antigravityShellProfileMarker}\n`)).toBe(true)
    expect(block).toContain([
      'case ":$PATH:" in',
      '  *":$HOME/.local/bin:"*) ;;',
      '  *) export PATH="$PATH:$HOME/.local/bin" ;;',
      'esac',
    ].join('\n'))
    expect(block.endsWith('# <<< xingmang-ai-manager antigravity <<<\n')).toBe(true)
    const fish = buildAntigravityFishProfile()
    expect(fish).toContain([
      'if not contains -- "$HOME/.local/bin" $PATH',
      '    set -gx PATH $PATH "$HOME/.local/bin"',
      'end',
    ].join('\n'))
    // agy reads the gateway from its own config file now: nothing here reads, sources or exports it.
    for (const text of [block, fish]) {
      expect(text).not.toContain(key)
      expect(text).not.toContain('AGY_')
      expect(text).not.toMatch(/gateway\.(sh|fish)|XingMangAI|source |\. "/)
    }
  })

  // The block alone, without a login shell's system profile in between (macOS's path_helper reorders PATH).
  it.runIf(fs.existsSync('/bin/sh'))('appends agy\'s folder once and leaves a PATH that already has it as it is', () => {
    const home = homeDirectory()
    const profile = path.join(home, 'block.sh')
    fs.writeFileSync(profile, buildAntigravityShellProfileBlock())
    function pathAfter(initial: string, times: number): string {
      const script = `${Array.from({ length: times }, () => '. "$1"').join('; ')}; printenv PATH`
      const result = spawnSync('/bin/sh', ['-c', script, 'sh', profile], { env: { HOME: home, PATH: initial }, timeout: 10_000 })
      return result.stdout.toString().trim()
    }
    expect(pathAfter('/usr/bin:/bin', 1)).toBe(`/usr/bin:/bin:${home}/.local/bin`)
    expect(pathAfter('/usr/bin:/bin', 2)).toBe(`/usr/bin:/bin:${home}/.local/bin`)
    expect(pathAfter(`${home}/.local/bin:/usr/bin:/bin`, 1)).toBe(`${home}/.local/bin:/usr/bin:/bin`)
    expect(pathAfter(`/usr/bin:${home}/.local/bin:/bin`, 2)).toBe(`/usr/bin:${home}/.local/bin:/bin`)
  })

  it('is appended once, on a line of its own, and an older version\'s block counts as there', () => {
    const block = buildAntigravityShellProfileBlock()
    expect(planAntigravityShellProfileAppend(null)).toBe(block)
    expect(planAntigravityShellProfileAppend('')).toBe(block)
    expect(planAntigravityShellProfileAppend('export A=1\n')).toBe(`\n${block}`)
    expect(planAntigravityShellProfileAppend('export A=1')).toBe(`\n\n${block}`)
    expect(planAntigravityShellProfileAppend(`export A=1\n${block}`)).toBe('')
    expect(planAntigravityShellProfileAppend(`export A=1\n${legacyShellProfileBlock()}`)).toBe('')
  })
})

// The writes take a POSIX home folder, as on a Mac; Windows temp folders are not one (same as macos-shell-profile.test.ts).
describe.runIf(process.platform !== 'win32')('ensureMacosAntigravityShellProfile', () => {
  it('appends the block after what the user wrote, and writes nothing else', async () => {
    const home = homeDirectory()
    const own = 'export AGY_LLM_GATEWAY_HEADERS="X-Team: a"\n'
    fs.writeFileSync(path.join(home, '.zprofile'), own)

    await expect(ensure(home, '/bin/zsh')).resolves.toBe('added')

    expect(fs.readFileSync(path.join(home, '.zprofile'), 'utf8')).toBe(`${own}\n${buildAntigravityShellProfileBlock()}`)
    expect(fs.readdirSync(home)).toEqual(['.zprofile'])
  })

  it('answers present when the block is there, its own or an older version\'s, and leaves the file alone', async () => {
    const home = homeDirectory()
    await ensure(home, '/bin/zsh')
    await expect(ensure(home, '/bin/zsh')).resolves.toBe('present')
    expect(count(fs.readFileSync(path.join(home, '.zprofile'), 'utf8'), antigravityShellProfileMarker)).toBe(1)

    const upgraded = homeDirectory()
    const before = `export A=1\n\n${legacyShellProfileBlock()}`
    fs.writeFileSync(path.join(upgraded, '.zprofile'), before)
    await expect(ensure(upgraded, '/bin/zsh')).resolves.toBe('present')
    expect(fs.readFileSync(path.join(upgraded, '.zprofile'), 'utf8')).toBe(before)
  })

  it('puts the block back when the user removed it', async () => {
    const home = homeDirectory()
    await ensure(home, '/bin/zsh')
    fs.writeFileSync(path.join(home, '.zprofile'), 'export A=1\n')

    await expect(ensure(home, '/bin/zsh')).resolves.toBe('added')
    expect(fs.readFileSync(path.join(home, '.zprofile'), 'utf8')).toBe(`export A=1\n\n${buildAntigravityShellProfileBlock()}`)
  })

  it('goes into the login file bash stops at', async () => {
    const home = homeDirectory()
    fs.writeFileSync(path.join(home, '.bash_profile'), 'export A=1\n')
    fs.writeFileSync(path.join(home, '.profile'), 'export B=1\n')

    await ensure(home, '/bin/bash')

    expect(fs.readFileSync(path.join(home, '.bash_profile'), 'utf8')).toContain(antigravityShellProfileMarker)
    expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toBe('export B=1\n')
    expect(fs.existsSync(path.join(home, '.zprofile'))).toBe(false)
  })

  it('gives fish a conf.d file of its own, and a zsh account that also has fish one as well', async () => {
    const fishHome = homeDirectory()
    await expect(ensure(fishHome, '/opt/homebrew/bin/fish')).resolves.toBe('added')
    expect(fs.readFileSync(fishProfilePath(fishHome), 'utf8')).toBe(buildAntigravityFishProfile())
    expect(fs.existsSync(path.join(fishHome, '.zprofile'))).toBe(false)

    const bothHome = homeDirectory()
    fs.mkdirSync(path.join(bothHome, '.config', 'fish'), { recursive: true })
    await ensure(bothHome, '/bin/zsh')
    expect(fs.readFileSync(path.join(bothHome, '.zprofile'), 'utf8')).toContain(antigravityShellProfileMarker)
    expect(fs.readFileSync(fishProfilePath(bothHome), 'utf8')).toBe(buildAntigravityFishProfile())

    // The terminal-commands file next to it is a different file, so the two never collide.
    expect(fs.readdirSync(path.dirname(fishProfilePath(bothHome)))).toEqual(['xingmang-ai-manager-antigravity.fish'])
  })

  it('reports a fish file it could not write without failing the call', async () => {
    const home = homeDirectory()
    fs.mkdirSync(path.dirname(fishProfilePath(home)), { recursive: true })
    fs.writeFileSync(fishProfilePath(home), 'set -gx A 1\n')
    const skipped: string[] = []

    await expect(ensure(home, '/bin/zsh', (displayPath) => skipped.push(displayPath))).resolves.toBe('added')
    expect(skipped).toEqual(['fish/conf.d/xingmang-ai-manager-antigravity.fish'])
    expect(fs.readFileSync(fishProfilePath(home), 'utf8')).toBe('set -gx A 1\n')
  })

  it('leaves the startup files alone for a shell it does not handle', async () => {
    const home = homeDirectory()
    await expect(ensure(home, '/bin/tcsh')).resolves.toBe('unsupported-shell')
    expect(fs.readdirSync(home)).toEqual([])
  })

  it('reports a startup file that is a link instead of following it, leaving the link and its target alone', async () => {
    const home = homeDirectory()
    const dotfiles = path.join(home, 'dotfiles-zprofile')
    fs.writeFileSync(dotfiles, 'export A=1\n')
    fs.symlinkSync(dotfiles, path.join(home, '.zprofile'))
    fs.mkdirSync(path.join(home, '.config', 'fish'), { recursive: true })
    const skipped: string[] = []

    await expect(ensure(home, '/bin/zsh', (displayPath, error) => skipped.push(`${displayPath}: ${error instanceof Error ? error.message : String(error)}`)))
      .resolves.toBe('skipped')

    expect(skipped).toEqual([expect.stringMatching(/^~\/\.zprofile: 终端启动设置（~\/\.zprofile）/)])
    expect(fs.lstatSync(path.join(home, '.zprofile')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(dotfiles, 'utf8')).toBe('export A=1\n')
    // The fish courtesy file waits too: the next install or command-line open asks for both again.
    expect(fs.existsSync(fishProfilePath(home))).toBe(false)
  })

  it('leaves a hard-linked startup file alone the same way', async () => {
    const home = homeDirectory()
    const other = path.join(home, 'shared-zprofile')
    fs.writeFileSync(other, 'export A=1\n')
    fs.linkSync(other, path.join(home, '.zprofile'))

    await expect(ensure(home, '/bin/zsh')).resolves.toBe('skipped')
    expect(fs.readFileSync(other, 'utf8')).toBe('export A=1\n')
  })
})

describe('the macOS-only guard', () => {
  it('runs only on macOS', async () => {
    await expect(ensureMacosAntigravityShellProfile({ platform: 'win32', homeDirectory: homeDirectory() }))
      .rejects.toThrow('只有 macOS 上')
    await expect(readMacosAntigravityEnvironment({ platform: 'linux', homeDirectory: homeDirectory() }))
      .rejects.toThrow('只有 macOS 上')
    await expect(clearMacosAntigravityEnvironment({ platform: 'win32', homeDirectory: homeDirectory() }))
      .rejects.toThrow('只有 macOS 上')
  })
})

describe.runIf(process.platform !== 'win32')('clearMacosAntigravityEnvironment', () => {
  it('resumes with either file and does not remove an edited sibling', async () => {
    const home = homeDirectory()
    const options = { platform: 'darwin', homeDirectory: home } as const
    for (const first of ['gateway.sh', 'gateway.fish'] as const) {
      writeLegacy(home)
      fs.unlinkSync(settingsPath(home, first))
      await expect(readMacosAntigravityEnvironment(options)).resolves.toEqual(environment)
      await expect(clearMacosAntigravityEnvironment(options)).resolves.toBe('removed')
      await expect(readMacosAntigravityEnvironment(options)).resolves.toEqual({})
    }
    writeLegacy(home)
    fs.appendFileSync(settingsPath(home, 'gateway.fish'), 'set -gx KEEP_ME 1\n')
    await expect(clearMacosAntigravityEnvironment(options)).rejects.toThrow('Antigravity')
    expect(fs.existsSync(settingsPath(home, 'gateway.sh'))).toBe(true)
    expect(fs.readFileSync(settingsPath(home, 'gateway.fish'), 'utf8')).toContain('KEEP_ME')
  })

  it('removes both settings files an older version wrote and leaves the startup file exactly as it was', async () => {
    const home = homeDirectory()
    const profile = `export EDITOR=vim\n\n${legacyShellProfileBlock()}`
    fs.writeFileSync(path.join(home, '.zprofile'), profile)
    writeLegacy(home)
    await expect(clearMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })).resolves.toBe('removed')
    expect(fs.existsSync(settingsPath(home, 'gateway.sh'))).toBe(false)
    expect(fs.existsSync(settingsPath(home, 'gateway.fish'))).toBe(false)
    expect(fs.readFileSync(path.join(home, '.zprofile'), 'utf8')).toBe(profile)
    await expect(readMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })).resolves.toEqual({})
  })

  it('answers unchanged when there is nothing to remove, before and after', async () => {
    const home = homeDirectory()
    await expect(clearMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })).resolves.toBe('unchanged')
    expect(fs.readdirSync(home)).toEqual([])
    writeLegacy(home)
    await clearMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })
    await expect(clearMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })).resolves.toBe('unchanged')
  })

  it('refuses a settings file that is a link instead of removing what it points at', async () => {
    const home = homeDirectory()
    writeLegacy(home)
    const elsewhere = path.join(home, 'elsewhere.sh')
    fs.writeFileSync(elsewhere, 'keep me\n')
    fs.rmSync(settingsPath(home, 'gateway.sh'))
    fs.symlinkSync(elsewhere, settingsPath(home, 'gateway.sh'))
    await expect(clearMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })).rejects.toThrow('Antigravity 的设置')
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('keep me\n')
  })
})

describe.runIf(process.platform !== 'win32')('readMacosAntigravityEnvironment', () => {
  it('reads nothing when an older version wrote nothing, and the four values it wrote', async () => {
    const home = homeDirectory()
    await expect(readMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })).resolves.toEqual({})
    writeLegacy(home)
    await expect(readMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })).resolves.toEqual(environment)
  })
})

// The promise itself: a new Terminal window, which starts a login shell, finds
// agy, and once the old settings files are gone, exports none of the four
// (they would win over Antigravity's own config file). Each shell runs
// wherever it is installed (CI's macOS runner has zsh and bash).
describe.runIf(process.platform !== 'win32')('a new login shell', () => {
  const zsh = findShell('zsh')
  const bash = findShell('bash')
  const fish = findShell('fish')
  const printAll = antigravityGatewayVariableNames.map((name) => `printenv ${name}`).join('; ')
  const expected = `${antigravityGatewayVariableNames.map((name) => environment[name]).join('\n')}\n`

  function runLoginShell(shell: string, home: string, command: string): { stdout: string; stderr: string } {
    // A login shell that hangs must fail the test, not stall the run: spawnSync blocks vitest's own timeout.
    const result = spawnSync(shell, ['-l', '-c', command], {
      env: { HOME: home, PATH: '/usr/bin:/bin', TERM: 'dumb' },
      cwd: home,
      timeout: 10_000,
    })
    if (result.error) throw result.error
    return { stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  }

  // The machine's own /etc/profile may put its folders in front (CI images do), so only the end is ours to check.
  function agyFolderEntries(pathValue: string, home: string): { count: number; last: boolean } {
    const entries = pathValue.trim().split(':')
    const folder = `${home}/.local/bin`
    return { count: entries.filter((entry) => entry === folder).length, last: entries.at(-1) === folder }
  }

  it.runIf(zsh !== null)('zsh finds agy\'s folder last on PATH, listed once even in a nested login shell, and no gateway values', async () => {
    const home = homeDirectory()
    await ensure(home, '/bin/zsh')
    const once = runLoginShell(zsh ?? '', home, `printenv PATH; ${printAll}; echo ok`)
    const [pathValue, marker] = once.stdout.split('\n')
    expect(agyFolderEntries(pathValue, home), once.stderr).toEqual({ count: 1, last: true })
    expect(marker).toBe('ok')
    const nested = runLoginShell(zsh ?? '', home, `${zsh} -l -c 'printenv PATH'`)
    expect(agyFolderEntries(nested.stdout, home), nested.stderr).toEqual({ count: 1, last: true })
  })

  it.runIf(bash !== null)('bash with an older version\'s block exports the old values until the files are cleared, then none, and still finds agy', async () => {
    const home = homeDirectory()
    fs.writeFileSync(path.join(home, '.bash_profile'), legacyShellProfileBlock())
    writeLegacy(home)
    const before = runLoginShell(bash ?? '', home, printAll)
    expect(before.stdout, before.stderr).toBe(expected)

    await clearMacosAntigravityEnvironment({ platform: 'darwin', homeDirectory: home })
    await expect(ensure(home, '/bin/bash')).resolves.toBe('present')
    const after = runLoginShell(bash ?? '', home, `${printAll}; echo ok; printenv PATH`)
    expect(after.stderr).toBe('')
    const [marker, pathValue] = after.stdout.split('\n')
    expect(marker).toBe('ok')
    expect(agyFolderEntries(pathValue, home)).toEqual({ count: 1, last: true })
  })

  it.runIf(bash !== null)('bash puts agy\'s folder last on PATH, and never lists it twice', async () => {
    const home = homeDirectory()
    await ensure(home, '/bin/bash')
    const added = runLoginShell(bash ?? '', home, 'printenv PATH')
    expect(agyFolderEntries(added.stdout, home), added.stderr).toEqual({ count: 1, last: true })
    const nested = runLoginShell(bash ?? '', home, `${bash} -l -c 'printenv PATH'`)
    expect(agyFolderEntries(nested.stdout, home), nested.stderr).toEqual({ count: 1, last: true })
    // Where an inherited entry ends up is the system's call: macOS's /etc/profile runs path_helper, which puts
    // its own folders first. Ours only must not add it again; that the block leaves it in place is checked
    // on the block alone, above.
    const already = spawnSync(bash ?? '', ['-l', '-c', 'printenv PATH'], {
      env: { HOME: home, PATH: `${home}/.local/bin:/usr/bin:/bin`, TERM: 'dumb' },
      cwd: home,
      timeout: 10_000,
    })
    expect(agyFolderEntries(already.stdout.toString(), home).count, already.stderr.toString()).toBe(1)
  })

  it.runIf(fish !== null)('fish finds agy\'s folder last on PATH and no gateway values', async () => {
    const home = homeDirectory()
    await ensure(home, '/opt/homebrew/bin/fish')
    const found = runLoginShell(fish ?? '', home, 'string join : $PATH')
    expect(agyFolderEntries(found.stdout, home), found.stderr).toEqual({ count: 1, last: true })
    const values = runLoginShell(fish ?? '', home, `${printAll}; echo ok`)
    expect(values.stdout, values.stderr).toBe('ok\n')
  })
})

describe('antigravity-macos-environment with random inputs', () => {
  const value = fc.string({ minLength: 1, maxLength: 30 }).filter((text) => !/[\0\r\n']/.test(text))
  const randomEnvironment = fc.record({
    AGY_LLM_GATEWAY_URL: value,
    AGY_LLM_GATEWAY_API_KEY: value,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: value,
    AGY_LLM_GATEWAY_MODELS: value,
  })

  it('reads back exactly the lines an older version wrote, whatever else the file holds, and never more than the four names', () => {
    const junk = fc.array(fc.string({ maxLength: 40 }).filter((text) => !/[\r\n]/.test(text)), { maxLength: 4 })
    fc.assert(fc.property(randomEnvironment, junk, (random, extra) => {
      const parsed = parseAntigravityPosixSettingsFile([...extra, legacyPosixFile(random)].join('\n'))
      expect(parsed).toEqual(random)
      expect(Object.keys(parseAntigravityPosixSettingsFile(extra.join('\n'))).every((name) => antigravityGatewayVariableNames.some((known) => known === name))).toBe(true)
    }))
  })
})
