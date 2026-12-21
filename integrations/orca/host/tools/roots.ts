import path from 'node:path'
import { resolveCodexHomeContext } from '../../../../electron/codex-home'
import { rootedMainServiceOptions } from '../../../../electron/main-service-options'
import type { SystemServiceOptions } from '../../../../electron/system-service'

interface ToolRootsInput {
  packaged: boolean
  dataDir: string
  home: string
  env: NodeJS.ProcessEnv
  terminalAccess?: Pick<SystemServiceOptions,
    'ensureWindowsUserPath' | 'removeWindowsUserPath' | 'ensureMacosShellProfile' | 'syncLinuxTerminalCommands'>
}

/** A development launch must never adopt the developer's live CLI profile via an inherited override. */
export function createOrcaToolRoots(input: ToolRootsInput) {
  const { packaged, dataDir, home } = input
  const userHome = packaged ? home : path.join(dataDir, 'tool-home')
  const env = { ...input.env }
  if (!packaged) {
    const inherited = new Set(['CODEX_HOME', 'XINGMANG_CODEX_HOME_OVERRIDE', 'HOME', 'USERPROFILE',
      'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'GROK_HOME'])
    for (const name of Object.keys(env)) if (inherited.has(name.toUpperCase())) delete env[name]
    Object.assign(env, {
      HOME: userHome, USERPROFILE: userHome, APPDATA: path.join(userHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(userHome, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(userHome, '.config'),
    })
  }
  const rooted = rootedMainServiceOptions(resolveCodexHomeContext({ isPackaged: packaged, userHome, env }))
  // An isolated HOME does not isolate the Windows registry or the user's login shell.
  return {
    ...rooted,
    system: { ...rooted.system, ...(packaged ? input.terminalAccess : {}), isolatedToolHome: !packaged },
  }
}
