import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as localData from './safe-local-data'
import {
  buildMacosFishProfile,
  buildMacosShellProfileBlock,
  ensureMacosShellProfile,
  macosShellProfileMarker,
  planMacosShellProfileAppend,
  planMacosShellProfileTarget,
  resolveMacosLoginShell,
} from './macos-shell-profile'

const temporaryDirectories: string[] = []

function homeDirectory(): string {
  // macOS puts the temp directory behind /var -> /private/var, which the
  // reparse-point guard would (rightly) refuse.
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-zprofile-')))
  temporaryDirectories.push(directory)
  return directory
}

function stampPath(home: string): string {
  return path.join(home, 'Library', 'Application Support', 'XingMangAI', 'terminal-commands-added')
}

// 下面每次调 ensureMacosShellProfile 都传 env: {}：不传就读这台机器自己的 XDG_CONFIG_HOME（GitHub 的 Linux 机器上设了），
// 既找错 fish 文件夹，也可能写进开发者真的 fish 设置。
function fishProfilePath(home: string): string {
  return path.join(home, '.config', 'fish', 'conf.d', 'xingmang-ai-manager.fish')
}

/** The system copy of the shell, else one from Homebrew (where fish usually comes from), or null. */
function findShell(name: string): string | null {
  return ['/bin', '/usr/bin', '/opt/homebrew/bin', '/usr/local/bin']
    .map((directory) => path.join(directory, name))
    .find((candidate) => fs.existsSync(candidate)) ?? null
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('buildMacosShellProfileBlock', () => {
  it('appends the managed CLI, Grok and app-downloaded Node directories after the existing PATH', () => {
    const block = buildMacosShellProfileBlock()
    expect(block.startsWith(`${macosShellProfileMarker}\n`)).toBe(true)
    expect(block).toContain('"$HOME/Library/Application Support/XingMangAI/Cli/npm/bin"')
    expect(block).toContain('"$HOME/.grok/bin"')
    expect(block).toContain('export PATH="$PATH:$xingmang_dir"')
    // The user's own Node must be found before the one the app downloaded.
    expect(block.indexOf('Runtime/node/bin')).toBeGreaterThan(block.indexOf('Cli/npm/bin'))
    expect(block.endsWith('\n')).toBe(true)
  })

  it.runIf(fs.existsSync('/bin/sh'))('adds each directory once, even when the profile is read twice', () => {
    const home = '/Users/ann'
    const script = `${buildMacosShellProfileBlock()}${buildMacosShellProfileBlock()}printf '%s' "$PATH"`
    const result = execFileSync('/bin/sh', ['-c', script], { env: { HOME: home, PATH: '/usr/bin:/bin' } }).toString()
    expect(result).toBe([
      '/usr/bin',
      '/bin',
      '/Users/ann/Library/Application Support/XingMangAI/Cli/npm/bin',
      '/Users/ann/.grok/bin',
      '/Users/ann/Library/Application Support/XingMangAI/Runtime/node/bin',
    ].join(':'))
  })
})

describe('buildMacosFishProfile', () => {
  it('appends the same directories in the same order, in fish syntax between the same markers', () => {
    const profile = buildMacosFishProfile()
    expect(profile.startsWith(`${macosShellProfileMarker}\n`)).toBe(true)
    expect(profile.endsWith('# <<< xingmang-ai-manager terminal commands <<<\n')).toBe(true)
    expect(profile).toContain('if not contains -- "$HOME/.grok/bin" $PATH')
    expect([...profile.matchAll(/set -gx PATH \$PATH "([^"]+)"/g)].map((match) => match[1])).toEqual([
      '$HOME/Library/Application Support/XingMangAI/Cli/npm/bin',
      '$HOME/.grok/bin',
      '$HOME/Library/Application Support/XingMangAI/Runtime/node/bin',
    ])
  })
})

describe('planMacosShellProfileAppend', () => {
  it('writes just the block into a missing or empty profile', () => {
    expect(planMacosShellProfileAppend(null)).toBe(buildMacosShellProfileBlock())
    expect(planMacosShellProfileAppend('')).toBe(buildMacosShellProfileBlock())
  })

  it('keeps a blank line between the user lines and the block', () => {
    expect(planMacosShellProfileAppend('eval "$(/opt/homebrew/bin/brew shellenv)"\n'))
      .toBe(`\n${buildMacosShellProfileBlock()}`)
    expect(planMacosShellProfileAppend('export A=1'))
      .toBe(`\n\n${buildMacosShellProfileBlock()}`)
  })

  it('adds nothing when the block is already there', () => {
    expect(planMacosShellProfileAppend(`export A=1\n\n${buildMacosShellProfileBlock()}`)).toBe('')
  })
})

describe('resolveMacosLoginShell', () => {
  it('knows zsh, bash and fish wherever they live and nothing else', () => {
    expect(resolveMacosLoginShell('/bin/zsh')).toBe('zsh')
    expect(resolveMacosLoginShell('/opt/homebrew/bin/zsh')).toBe('zsh')
    expect(resolveMacosLoginShell('/bin/bash')).toBe('bash')
    expect(resolveMacosLoginShell('/usr/local/bin/bash')).toBe('bash')
    expect(resolveMacosLoginShell('/opt/homebrew/bin/fish')).toBe('fish')
    expect(resolveMacosLoginShell('/bin/tcsh')).toBeNull()
    expect(resolveMacosLoginShell('/bin/sh')).toBeNull()
    expect(resolveMacosLoginShell('')).toBeNull()
    expect(resolveMacosLoginShell(null)).toBeNull()
  })
})

describe('planMacosShellProfileTarget', () => {
  function target(shell: 'zsh' | 'bash' | 'fish', existing: readonly string[] = []) {
    return planMacosShellProfileTarget({
      shell,
      homeDirectory: '/Users/ann',
      fishConfigDirectory: '/Users/ann/.config/fish',
      exists: (filePath) => existing.includes(filePath),
    })
  }

  it('keeps zsh on ~/.zprofile whatever else is there', () => {
    expect(target('zsh', ['/Users/ann/.bash_profile', '/Users/ann/.profile']))
      .toEqual({ kind: 'posix', filePath: '/Users/ann/.zprofile', displayPath: '~/.zprofile' })
  })

  it('picks for bash the first of its login files that exists, the only one it reads', () => {
    expect(target('bash', ['/Users/ann/.bash_profile', '/Users/ann/.bash_login', '/Users/ann/.profile']).displayPath).toBe('~/.bash_profile')
    expect(target('bash', ['/Users/ann/.bash_login', '/Users/ann/.profile']).displayPath).toBe('~/.bash_login')
    expect(target('bash', ['/Users/ann/.profile'])).toEqual({ kind: 'posix', filePath: '/Users/ann/.profile', displayPath: '~/.profile' })
  })

  it('creates ~/.profile for bash when it has none of them, never ~/.bash_profile', () => {
    expect(target('bash', ['/Users/ann/.zprofile', '/Users/ann/.bashrc']))
      .toEqual({ kind: 'posix', filePath: '/Users/ann/.profile', displayPath: '~/.profile' })
  })

  it('gives fish a conf.d file of its own', () => {
    expect(target('fish', ['/Users/ann/.zprofile'])).toEqual({
      kind: 'fish',
      filePath: '/Users/ann/.config/fish/conf.d/xingmang-ai-manager.fish',
      displayPath: 'fish/conf.d/xingmang-ai-manager.fish',
    })
  })
})

describe('workbench macOS shell profile authorization', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it.each(['zsh', 'fish'])('stops before creating or appending to the %s profile when access expires during the read', async (shell) => {
    let current = true
    vi.spyOn(localData, 'readSafeUtf8File').mockImplementation(async () => { current = false; return null })
    const append = vi.spyOn(localData, 'appendSafeUtf8File').mockResolvedValue(undefined)
    const appendSync = vi.spyOn(localData, 'appendSafeUtf8FileSync').mockImplementation(() => {})
    const mkdir = vi.spyOn(localData, 'ensureSafeDataDirectory').mockImplementation(() => {})
    const write = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockResolvedValue(undefined)
    await expect(ensureMacosShellProfile({
      reason: 'install', homeDirectory: '/Users/fixture', loginShell: shell, env: {},
      assertCurrent: () => { if (!current) throw new Error('已停用') },
    })).rejects.toThrow('已停用')
    expect(append).not.toHaveBeenCalled()
    expect(appendSync).not.toHaveBeenCalled()
    expect(mkdir).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })

  it.each(['zsh', 'fish'])('revalidates the %s atomic write immediately before replacing its target', async (shell) => {
    let current = true
    vi.spyOn(localData, 'readSafeUtf8File').mockResolvedValue(shell === 'fish' ? null : macosShellProfileMarker)
    vi.spyOn(localData, 'ensureSafeDataDirectory').mockImplementation(() => {})
    const write = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementation(async (_file, _content, _label, options) => {
      current = false
      await options?.beforeReplace?.()
    })
    await expect(ensureMacosShellProfile({
      reason: 'install', homeDirectory: '/Users/fixture', loginShell: shell, env: {},
      assertCurrent: () => { if (!current) throw new Error('已停用') },
    })).rejects.toThrow('已停用')
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0][3]?.beforeReplace).toBeTypeOf('function')
  })
})

// Writes real startup files under a POSIX home; the code only ever runs on macOS,
// and a Windows temp directory is not a POSIX absolute path.
describe.runIf(process.platform !== 'win32')('ensureMacosShellProfile', () => {
  it('creates ~/.zprofile with the block and records that it did', async () => {
    const home = homeDirectory()

    await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('added')

    expect(fs.readFileSync(path.join(home, '.zprofile'), 'utf8')).toBe(buildMacosShellProfileBlock())
  })

  it('appends after what the user wrote and is a no-op the second time', async () => {
    const home = homeDirectory()
    const profile = path.join(home, '.zprofile')
    fs.writeFileSync(profile, 'eval "$(/opt/homebrew/bin/brew shellenv)"\n')

    await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('added')
    await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('present')

    expect(fs.readFileSync(profile, 'utf8')).toBe(`eval "$(/opt/homebrew/bin/brew shellenv)"\n\n${buildMacosShellProfileBlock()}`)
  })

  it('at startup leaves a profile alone once it has been handled, so a removed block stays removed', async () => {
    const home = homeDirectory()
    fs.mkdirSync(path.dirname(stampPath(home)), { recursive: true })

    await expect(ensureMacosShellProfile({ reason: 'startup', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('added')
    expect(fs.existsSync(stampPath(home))).toBe(true)
    fs.writeFileSync(path.join(home, '.zprofile'), 'export A=1\n')

    await expect(ensureMacosShellProfile({ reason: 'startup', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('already-handled')
    expect(fs.readFileSync(path.join(home, '.zprofile'), 'utf8')).toBe('export A=1\n')

    // Installing a tool again is an explicit ask, so the block comes back.
    await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('added')
  })

  it('does not write anything, the record included, for a login shell it does not handle', async () => {
    const home = homeDirectory()

    await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/tcsh', env: {} })).resolves.toBe('unsupported-shell')

    expect(fs.readdirSync(home)).toEqual([])
  })

  it('refuses to write through a symlinked profile', async () => {
    const home = homeDirectory()
    const target = path.join(home, 'dotfiles-zprofile')
    fs.writeFileSync(target, 'export A=1\n')
    fs.symlinkSync(target, path.join(home, '.zprofile'))

    await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).rejects.toThrow('终端启动设置')

    expect(fs.readFileSync(target, 'utf8')).toBe('export A=1\n')
  })

  // SH-12：登录 shell 还是 zsh、bash，只在「终端」或 iTerm 里改成开 fish 的客户，fish 的设置文件夹在就另给一份。
  describe('for a zsh account that also uses fish', () => {
    it('also writes the fish file when the fish config folder exists', async () => {
      const home = homeDirectory()
      fs.mkdirSync(path.join(home, '.config', 'fish'), { recursive: true })

      await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('added')
      await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('present')

      expect(fs.readFileSync(path.join(home, '.zprofile'), 'utf8')).toBe(buildMacosShellProfileBlock())
      expect(fs.readFileSync(fishProfilePath(home), 'utf8')).toBe(buildMacosFishProfile())
    })

    it('reports added when only the fish file was missing', async () => {
      const home = homeDirectory()
      fs.writeFileSync(path.join(home, '.zprofile'), buildMacosShellProfileBlock())
      fs.mkdirSync(path.join(home, '.config', 'fish'), { recursive: true })

      await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('added')

      expect(fs.readFileSync(fishProfilePath(home), 'utf8')).toBe(buildMacosFishProfile())
    })

    it('does not create a fish config folder that is not there', async () => {
      const home = homeDirectory()

      await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })).resolves.toBe('added')

      expect(fs.existsSync(path.join(home, '.config'))).toBe(false)
    })

    it('keeps the zsh result and reports the fish file when the fish folder is a link', async () => {
      const home = homeDirectory()
      const dotfiles = path.join(home, 'dotfiles', 'fish')
      fs.mkdirSync(dotfiles, { recursive: true })
      fs.mkdirSync(path.join(home, '.config'))
      fs.symlinkSync(dotfiles, path.join(home, '.config', 'fish'))
      fs.mkdirSync(path.dirname(stampPath(home)), { recursive: true })
      const skipped: string[] = []

      await expect(ensureMacosShellProfile({
        reason: 'install',
        homeDirectory: home,
        loginShell: '/bin/zsh',
        env: {},
        skipped: (file) => skipped.push(file),
      })).resolves.toBe('added')

      expect(skipped).toEqual(['fish/conf.d/xingmang-ai-manager.fish'])
      expect(fs.readFileSync(path.join(home, '.zprofile'), 'utf8')).toBe(buildMacosShellProfileBlock())
      expect(fs.readdirSync(dotfiles)).toEqual([])
      expect(fs.existsSync(stampPath(home))).toBe(true)
    })
  })

  describe('for a bash account', () => {
    function ensure(home: string, reason: 'install' | 'startup' = 'install') {
      return ensureMacosShellProfile({ reason, homeDirectory: home, loginShell: '/bin/bash', env: {} })
    }

    it('appends to an existing ~/.bash_profile and leaves ~/.profile, which bash then skips, alone', async () => {
      const home = homeDirectory()
      fs.writeFileSync(path.join(home, '.bash_profile'), 'source ~/.bashrc\n')
      fs.writeFileSync(path.join(home, '.profile'), 'export A=1\n')

      await expect(ensure(home)).resolves.toBe('added')
      await expect(ensure(home)).resolves.toBe('present')

      expect(fs.readFileSync(path.join(home, '.bash_profile'), 'utf8')).toBe(`source ~/.bashrc\n\n${buildMacosShellProfileBlock()}`)
      expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toBe('export A=1\n')
    })

    it('appends to ~/.profile when that is the only one', async () => {
      const home = homeDirectory()
      fs.writeFileSync(path.join(home, '.profile'), 'export A=1')

      await expect(ensure(home)).resolves.toBe('added')

      expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toBe(`export A=1\n\n${buildMacosShellProfileBlock()}`)
      expect(fs.existsSync(path.join(home, '.bash_profile'))).toBe(false)
    })

    it('creates ~/.profile, never ~/.bash_profile, when there is neither', async () => {
      const home = homeDirectory()

      await expect(ensure(home)).resolves.toBe('added')

      expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toBe(buildMacosShellProfileBlock())
      expect(fs.existsSync(path.join(home, '.bash_profile'))).toBe(false)
    })

    it('catches up at startup on a computer that was skipped before, then only once', async () => {
      // Back when only zsh was handled, nothing was written for this account, not even the record.
      const home = homeDirectory()
      fs.mkdirSync(path.dirname(stampPath(home)), { recursive: true })

      await expect(ensure(home, 'startup')).resolves.toBe('added')
      await expect(ensure(home, 'startup')).resolves.toBe('already-handled')

      expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toBe(buildMacosShellProfileBlock())
    })

    it('passes over a ~/.bash_profile that links to nothing, as bash does', async () => {
      const home = homeDirectory()
      fs.symlinkSync(path.join(home, 'gone'), path.join(home, '.bash_profile'))
      fs.writeFileSync(path.join(home, '.profile'), 'export B=1\n')

      await expect(ensure(home)).resolves.toBe('added')

      expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toBe(`export B=1\n\n${buildMacosShellProfileBlock()}`)
      expect(fs.readlinkSync(path.join(home, '.bash_profile'))).toBe(path.join(home, 'gone'))
      expect(fs.existsSync(path.join(home, 'gone'))).toBe(false)
    })

    it('refuses a symlinked ~/.bash_profile instead of falling back to a ~/.profile bash would not read', async () => {
      const home = homeDirectory()
      const dotfile = path.join(home, 'dotfiles-bash_profile')
      fs.writeFileSync(dotfile, 'export A=1\n')
      fs.symlinkSync(dotfile, path.join(home, '.bash_profile'))
      fs.writeFileSync(path.join(home, '.profile'), 'export B=1\n')

      await expect(ensure(home)).rejects.toThrow('终端启动设置（~/.bash_profile）')

      expect(fs.readFileSync(dotfile, 'utf8')).toBe('export A=1\n')
      expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toBe('export B=1\n')
    })

    it('refuses a ~/.profile with a second hard link', async () => {
      const home = homeDirectory()
      fs.writeFileSync(path.join(home, '.profile'), 'export A=1\n')
      fs.linkSync(path.join(home, '.profile'), path.join(home, 'profile-backup'))

      await expect(ensure(home)).rejects.toThrow('终端启动设置（~/.profile）')

      expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toBe('export A=1\n')
    })
  })

  describe('for a fish account', () => {
    function ensure(home: string, env: NodeJS.ProcessEnv = {}) {
      return ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/opt/homebrew/bin/fish', env })
    }

    it('creates a conf.d file of its own instead of editing config.fish, once', async () => {
      const home = homeDirectory()
      const configFish = path.join(home, '.config', 'fish', 'config.fish')
      fs.mkdirSync(path.dirname(configFish), { recursive: true })
      fs.writeFileSync(configFish, 'set -g fish_greeting\n')

      await expect(ensure(home)).resolves.toBe('added')
      await expect(ensure(home)).resolves.toBe('present')

      expect(fs.readFileSync(configFish, 'utf8')).toBe('set -g fish_greeting\n')
      expect(fs.readFileSync(fishProfilePath(home), 'utf8')).toBe(buildMacosFishProfile())
      expect(fs.existsSync(path.join(home, '.zprofile'))).toBe(false)
    })

    it('follows XDG_CONFIG_HOME', async () => {
      const home = homeDirectory()
      const configHome = homeDirectory()

      await expect(ensure(home, { XDG_CONFIG_HOME: configHome })).resolves.toBe('added')

      expect(fs.readFileSync(path.join(configHome, 'fish', 'conf.d', 'xingmang-ai-manager.fish'), 'utf8')).toBe(buildMacosFishProfile())
      expect(fs.existsSync(path.join(home, '.config'))).toBe(false)
    })

    it('leaves a conf.d file of the same name it did not write alone', async () => {
      const home = homeDirectory()
      fs.mkdirSync(path.dirname(fishProfilePath(home)), { recursive: true })
      fs.writeFileSync(fishProfilePath(home), 'set -gx A 1\n')

      await expect(ensure(home)).rejects.toThrow('终端启动设置（fish/conf.d/xingmang-ai-manager.fish）已被别的内容占用')

      expect(fs.readFileSync(fishProfilePath(home), 'utf8')).toBe('set -gx A 1\n')
    })
  })
})

// The promise itself: a new Terminal window, which starts a login shell, runs
// what the app installed by name. Each shell runs wherever it is installed
// (CI's macOS runner has zsh and bash). The command gets a name of its own: a
// real `claude` the machine already has, earlier on PATH, rightly wins.
describe.runIf(process.platform !== 'win32')('a new login shell after the check', () => {
  const zsh = findShell('zsh')
  const bash = findShell('bash')
  const fish = findShell('fish')

  function installProbe(home: string): string {
    const bin = path.join(home, 'Library', 'Application Support', 'XingMangAI', 'Cli', 'npm', 'bin')
    fs.mkdirSync(bin, { recursive: true })
    const target = path.join(bin, 'xingmang-probe')
    fs.writeFileSync(target, '#!/bin/sh\necho probe\n', { mode: 0o755 })
    return target
  }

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

  it.runIf(zsh !== null)('zsh finds it by name', async () => {
    const home = homeDirectory()
    const probe = installProbe(home)

    await ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/zsh', env: {} })

    const { stdout, stderr } = runLoginShell(zsh ?? '', home, 'command -v xingmang-probe')
    expect(stdout, stderr).toBe(`${probe}\n`)
  })

  it.runIf(bash !== null)('bash finds it by name, whichever of its login files it reads', async () => {
    const layouts: Array<Record<string, string>> = [
      { '.bash_profile': 'export A=1\n', '.profile': 'export B=1\n' },
      { '.profile': 'export B=1\n' },
      {},
    ]
    for (const files of layouts) {
      const home = homeDirectory()
      const probe = installProbe(home)
      for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(home, name), content)

      await ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/bash', env: {} })

      const { stdout, stderr } = runLoginShell(bash ?? '', home, 'command -v xingmang-probe')
      expect(stdout, stderr).toBe(`${probe}\n`)
    }
  })

  it.runIf(bash !== null)('bash, like the check, reads ~/.profile past a ~/.bash_profile that links to nothing', async () => {
    const home = homeDirectory()
    const probe = installProbe(home)
    fs.symlinkSync(path.join(home, 'gone'), path.join(home, '.bash_profile'))
    fs.writeFileSync(path.join(home, '.profile'), 'export B=1\n')

    await expect(ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/bin/bash', env: {} })).resolves.toBe('added')

    const { stdout, stderr } = runLoginShell(bash ?? '', home, 'command -v xingmang-probe')
    expect(stdout, stderr).toBe(`${probe}\n`)
  })

  it.runIf(fish !== null)('fish finds it by name and lists each folder once, even when the file is read again', async () => {
    const home = homeDirectory()
    const probe = installProbe(home)

    await ensureMacosShellProfile({ reason: 'install', homeDirectory: home, loginShell: '/opt/homebrew/bin/fish', env: {} })

    const found = runLoginShell(fish ?? '', home, 'command -v xingmang-probe')
    expect(found.stdout, found.stderr).toBe(`${probe}\n`)
    const entries = runLoginShell(fish ?? '', home, `source '${fishProfilePath(home)}'; printf '%s\\n' $PATH`).stdout.split('\n')
    expect(entries.filter((entry) => entry === path.dirname(probe))).toHaveLength(1)
    expect(entries.filter((entry) => entry === path.join(home, '.grok', 'bin'))).toHaveLength(1)
  })
})
