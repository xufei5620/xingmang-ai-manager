import path from 'node:path'
import { readDirectoryEntries } from './bounded-directory'

interface WorkbenchCliPaths {
  directories: string[]
  complete: boolean
}

function localDirectory(value: string | undefined): value is string {
  return !!value && path.isAbsolute(value) && !value.includes(path.delimiter)
    && !/[\0\r\n]/.test(value) && !/^[\\/]{2}/.test(value)
}

// Orca also checks install directories on a cold GUI start. These extra locations are
// file evidence only. Never run a login shell, read shell startup files or pick a Node
// version for execution here. An inaccessible or oversized directory cannot prove absence.
async function readWorkbenchCliPaths(
  platform: NodeJS.Platform, home: string, readWindowsPath: () => Promise<string | null>,
): Promise<WorkbenchCliPaths> {
  const env = process.env
  const directories = (env.PATH ?? env.Path ?? env.path ?? '').split(path.delimiter)
  let complete = true
  if (platform === 'win32') {
    const live = await readWindowsPath().catch(() => null)
    if (live === null) complete = false
    else directories.push(...live.split(path.win32.delimiter))
    const local = localDirectory(env.LOCALAPPDATA) ? env.LOCALAPPDATA : path.join(home, 'AppData', 'Local')
    const roaming = localDirectory(env.APPDATA) ? env.APPDATA : path.join(home, 'AppData', 'Roaming')
    const fnm = localDirectory(env.FNM_DIR) ? [env.FNM_DIR] : [path.join(roaming, 'fnm'), path.join(home, '.fnm')]
    directories.push(
      ...fnm.map(base => path.join(base, 'aliases', 'default')),
      path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'),
      path.join(local, 'pnpm'), path.join(local, 'Yarn', 'bin'),
    )
  } else {
    const data = localDirectory(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share')
    const fnm = [env.FNM_DIR, path.join(data, 'fnm'), path.join(home, '.fnm')]
    if (platform === 'darwin') fnm.push(path.join(home, 'Library', 'Application Support', 'fnm'))
    for (const base of fnm) {
      if (localDirectory(base)) directories.push(path.join(base, 'aliases', 'default', 'bin'))
    }
    directories.push(path.join(home, '.yarn', 'bin'), path.join(home, '.local', 'share', 'pnpm'))
    // Only the set of installed versions matters, so no need to follow nvm alias files.
    for (const base of new Set([env.NVM_DIR, path.join(home, '.nvm')])) {
      if (!localDirectory(base)) continue
      const root = path.join(base, 'versions', 'node')
      try {
        for (const entry of await readDirectoryEntries(root, 128, 'Node.js 版本目录')) {
          if (entry.isDirectory() && /^v?\d+\.\d+\.\d+$/.test(entry.name)) {
            directories.push(path.join(root, entry.name, 'bin'))
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') complete = false
      }
    }
  }
  const normalized = directories.map(item => item.trim().replace(/^"(.*)"$/, '$1'))
  return { directories: normalized.filter(localDirectory), complete }
}

/** Share the current scan across providers, never a cached negative across install checks. */
export function createWorkbenchCliPathReader(
  platform: NodeJS.Platform, home: string, readWindowsPath: () => Promise<string | null>,
) {
  let pending: Promise<WorkbenchCliPaths> | undefined
  return function read() {
    pending ??= readWorkbenchCliPaths(platform, home, readWindowsPath).finally(() => { pending = undefined })
    return pending
  }
}
