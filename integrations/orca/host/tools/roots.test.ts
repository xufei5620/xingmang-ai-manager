import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { commandEnvironment } from '../../../../electron/command-runner'
import { createOrcaToolRoots } from './roots'

describe('Orca provider roots', () => {
  const home = path.resolve('mock-user')
  const dataDir = path.resolve('mock-data')
  const env = {
    CODEX_HOME: path.join(home, 'existing'),
    XINGMANG_CODEX_HOME_OVERRIDE: path.join(home, 'own'),
    Claude_Config_Dir: path.join(home, '.claude'),
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'roaming'),
    LOCALAPPDATA: path.join(home, 'local'),
  }
  const terminalAccess = {
    ensureWindowsUserPath: vi.fn(),
    removeWindowsUserPath: vi.fn(),
    ensureMacosShellProfile: vi.fn(),
    syncLinuxTerminalCommands: vi.fn(),
  }

  it('withholds every user terminal callback from a development install', () => {
    const { system } = createOrcaToolRoots({ packaged: false, home, dataDir, env, terminalAccess })
    expect(system.isolatedToolHome).toBe(true)
    for (const name of Object.keys(terminalAccess)) expect(system).not.toHaveProperty(name)
  })

  it('retains the host terminal callbacks in packaged builds', () => {
    const { system } = createOrcaToolRoots({ packaged: true, home, dataDir, env, terminalAccess })
    expect(system).toMatchObject({ isolatedToolHome: false, ...terminalAccess })
  })

  it.runIf(process.platform === 'win32')('keeps isolated npm and Grok commands in the app search path', () => {
    const { system } = createOrcaToolRoots({ packaged: false, home, dataDir, env, terminalAccess })
    const directories = commandEnvironment(system.codexEnv).PATH?.split(path.delimiter)
    expect(directories).toContain(path.join(dataDir, 'tool-home', 'AppData', 'Roaming', 'npm'))
    expect(directories).toContain(path.join(dataDir, 'tool-home', '.grok', 'bin'))
    expect(system.codexEnv).not.toHaveProperty('PATH')
  })

  it('keeps development writes and restores separate from the inherited user profiles', () => {
    const roots = createOrcaToolRoots({ packaged: false, home, dataDir, env })
    const userHome = path.join(dataDir, 'tool-home')
    expect(roots.system.providerRoots).toEqual({ userHome, codexHome: path.join(userHome, '.codex') })
    expect(roots.backups.providerRoots).toEqual(roots.system.providerRoots)
    expect(roots.system.codexEnv).not.toHaveProperty('Claude_Config_Dir')
    for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'APPDATA', 'LOCALAPPDATA']) {
      expect(roots.system.codexEnv[key]?.startsWith(userHome)).toBe(true)
    }
    expect(env.USERPROFILE).toBe(home)
  })

  it('uses the installed Codex home for both configuration and backup in a packaged app', () => {
    const roots = createOrcaToolRoots({ packaged: true, home, dataDir, env })
    expect(roots.system.providerRoots).toEqual({ userHome: home, codexHome: env.CODEX_HOME })
    expect(roots.backups.providerRoots).toEqual(roots.system.providerRoots)
  })
})
