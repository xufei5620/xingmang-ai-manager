import fs from 'node:fs/promises'
import path from 'node:path'
import { readBoundedFilePrefix, readBoundedUtf8File } from '../../../../electron/bounded-file'
import { activeProviderIds, cliCatalog, type ActiveProviderId } from '../../../../electron/catalog'
import { findReparseComponent } from '../../../../electron/safe-local-data'
import { readGrokLocalVersionForExecutable } from '../../../../electron/system-scan-service'
import { isExactCliVersion } from '../../../../electron/versions'
import { readWindowsLivePath } from '../../../../electron/windows-live-path'
import { parseWindowsExecutableMachine } from '../../../../electron/windows-processor'
import { resolveWindowsSystemRoot } from '../../../../electron/windows-system-root'

type Program = ActiveProviderId | 'antigravity'
type Installation = { version?: string }
type Programs = Partial<Record<Program, Installation>>
const programs: readonly Program[] = [...activeProviderIds, 'antigravity']

// A persisted PATH is a search hint only. Never inherit the development
// process's PATH, expand arbitrary environment values or follow UNC paths.
async function persistedDirectories(home: string): Promise<string[]> {
  try {
    const systemRoot = resolveWindowsSystemRoot()
    const raw = await readWindowsLivePath(path.join(systemRoot, 'System32'), {
      USERPROFILE: home, HOME: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      SystemRoot: systemRoot, WINDIR: systemRoot, SystemDrive: path.parse(systemRoot).root.slice(0, 2),
    })
    return (raw ?? '').split(';', 256).map((item) => item.trim().replace(/^"(.*)"$/, '$1'))
  } catch {
    return []
  }
}

function ordinarySegment(part: string): boolean {
  return !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?:\.|$)/i.test(part)
}

function standaloneDirectory(directory: string): boolean {
  if (!/^[a-z]:[\\/]/i.test(directory) || directory.length > 2048 || /[%:*?"<>|\x00-\x1f]/.test(directory.slice(2))) return false
  const parts = directory.slice(3).split(/[\\/]+/).filter(Boolean)
  return parts.length > 0 && parts.every((part) => ordinarySegment(part)
    && !/^(?:agent-runtimes|node_modules|windowsapps|resources|app\.asar\.unpacked|\.vscode(?:-insiders)?|\.cursor)$/i.test(part))
}

// Stop at a junction before descending into it. Keep the negative probes
// asynchronous: the registry can contain dozens of unrelated directories.
async function ordinaryDirectory(directory: string): Promise<boolean> {
  let current = path.parse(directory).root
  for (const part of directory.slice(current.length).split(path.sep)) {
    current = path.join(current, part)
    const stat = await fs.lstat(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false
  }
  // A short path alias must not hide a desktop bundle or a chat runtime.
  return standaloneDirectory(await fs.realpath(directory))
}

// Match the complete npm cmd-shim, including its invocation. A package
// directory or a .cmd merely mentioning its name is not an installation.
function matchesNpmShim(text: string, target: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim().replace(/[ \t]+/g, ' ')).filter(Boolean)
  const script = lines.join('\n').toLowerCase()
  const entry = '"%dp0%\\' + target.toLowerCase() + '" %*'
  const legacyEntry = entry.replace('%dp0%', '%~dp0')
  const header = [
    '@echo off', 'goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b', ':start', 'setlocal', 'call :find_dp0',
  ]
  const launch = 'endlocal & goto #_undefined_# 2>nul || title %comspec% & '
  if (target.toLowerCase().endsWith('.exe')) {
    return script === [...header, entry].join('\n') || script === [...header, launch + entry].join('\n')
      || script === '@' + legacyEntry
  }
  return script === [
    ...header, 'if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"', ') else (',
    'set "_prog=node"', 'set pathext=%pathext:;.js;=;%', ')', launch + '"%_prog%" ' + entry,
  ].join('\n') || script === [
    '@if exist "%~dp0\\node.exe" (', '"%~dp0\\node.exe" ' + legacyEntry, ') else (',
    '@setlocal', '@set pathext=%pathext:;.js;=;%', 'node ' + legacyEntry, ')',
  ].join('\n')
}

async function isNative(file: string): Promise<boolean> {
  const { bytes } = await readBoundedFilePrefix(file, 4096, '命令行程序')
  return parseWindowsExecutableMachine(bytes) !== null
}

async function npmInstallation(directory: string, id: ActiveProviderId): Promise<Installation | null> {
  const { command, packageName } = cliCatalog[id]
  const script = await readBoundedUtf8File(path.join(directory, command + '.cmd'), 8192, 'npm 启动脚本')
  const pkg = path.join('node_modules', packageName)
  const root = path.join(directory, pkg)
  if (findReparseComponent(root)) return null
  const manifest = JSON.parse(await readBoundedUtf8File(path.join(root, 'package.json'), 256 * 1024, 'npm 包信息'))
  if (manifest?.name !== packageName) return null
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[command]
  if (typeof bin !== 'string' || bin.length > 256) return null
  const entry = bin.replace(/^\.[\\/]/, '')
  if (!/^(?:[\w-]+[\\/])*[\w.-]+\.(?:[cm]?js|exe)$/i.test(entry)) return null
  if (!entry.split(/[\\/]/).every(ordinarySegment)) return null
  if (!matchesNpmShim(script, path.join(pkg, entry))) return null
  const file = path.join(root, entry)
  if (findReparseComponent(file)) return null
  if (/\.exe$/i.test(file)) {
    if (!await isNative(file)) return null
  } else if (!(await readBoundedFilePrefix(file, 1, 'npm 程序入口')).size) return null
  return isExactCliVersion(manifest.version) && manifest.version.length <= 128 ? { version: manifest.version } : {}
}

async function inspect(directory: string, id: Program, home: string): Promise<Installation | null> {
  const command = id === 'antigravity' ? 'agy' : cliCatalog[id].command
  const file = path.join(directory, command + '.exe')
  if (await isNative(file).catch(() => false)) {
    if (id === 'grok' && directory.toLowerCase() === path.join(home, '.grok', 'bin').toLowerCase()) {
      const version = await readGrokLocalVersionForExecutable(file, { homeDirectory: home, managedDirectory: null })
      if (version && version.length <= 128) return { version }
    }
    return {}
  }
  return id === 'antigravity' ? null : npmInstallation(directory, id).catch(() => null)
}

// Only installation evidence leaves this module. No path here is an
// authorization to launch, update, configure or remove the user's program.
export async function detectLocalPrograms(home: string): Promise<Programs> {
  if (process.platform !== 'win32' || !standaloneDirectory(home)) return {}
  const found: Programs = {}
  const visited = new Set<string>()
  const candidates: Array<[string, readonly Program[]]> = [
    ...(await persistedDirectories(home)).map((dir): [string, readonly Program[]] => [dir, programs]),
    [path.join(home, '.local', 'bin'), programs],
    [path.join(home, '.grok', 'bin'), ['grok']],
    [path.join(home, 'AppData', 'Local', 'agy', 'bin'), ['antigravity']],
    [path.join(home, 'AppData', 'Local', 'Programs', 'OpenAI', 'Codex', 'bin'), ['codex']],
    [path.join(home, 'AppData', 'Roaming', 'npm'), activeProviderIds],
  ]
  for (const [raw, ids] of candidates) {
    if (!standaloneDirectory(raw)) continue
    const directory = path.normalize(raw).replace(/\\$/, '')
    const key = directory.toLowerCase()
    if (visited.has(key)) continue
    visited.add(key)
    if (!await ordinaryDirectory(directory).catch(() => false)) continue
    await Promise.all(ids.map(async (id) => {
      if (found[id]) return
      const installation = await inspect(directory, id, home)
      if (installation) found[id] = installation
    }))
    if (programs.every((id) => found[id])) break
  }
  return found
}
