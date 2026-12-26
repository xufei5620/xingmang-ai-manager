import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import { trustedCommandEnvironment } from './command-runner'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from './powershell-constrained-language'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'
import { resolveWindowsMachinePaths } from './windows-machine-paths'
import { resolveWindowsPowerShellExecutable } from './windows-elevation'

const execFileAsync = promisify(execFile)
export const hiddenFilesFolderVariable = 'XINGMANG_HIDDEN_FILES_FOLDER'
const keepMs = 60_000

/**
 * Node 的 `lstat` 不给 Windows 的隐藏、系统两个属性，只能另问系统。
 * The folder is chosen by the customer, so it travels in an environment
 * variable and is only ever used with -LiteralPath; it is never part of the script.
 */
export function buildHiddenFilesScript(): string {
  return [
    powerShellUtf8OutputStatement,
    '$ErrorActionPreference = "Stop"',
    buildPowerShellModuleImportStatement(['Microsoft.PowerShell.Management']),
    `$folder = $env:${hiddenFilesFolderVariable}`,
    '$hidden = @(Get-ChildItem -LiteralPath $folder -Force -File -Hidden | ForEach-Object { $_.Name })',
    '$system = @(Get-ChildItem -LiteralPath $folder -Force -File -System | ForEach-Object { $_.Name })',
    ...buildPowerShellJsonOutputStatements('@{ names = @($hidden + $system) } | ConvertTo-Json -Compress'),
  ].join('\n')
}

export function parseHiddenFiles(output: string): ReadonlySet<string> {
  const value: unknown = JSON.parse(output.trim())
  const names = typeof value === 'object' && value !== null && 'names' in value ? value.names : null
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) throw new Error('隐藏文件清单无法识别')
  return new Set(names)
}

async function readHiddenFiles(folder: string): Promise<ReadonlySet<string>> {
  const machinePaths = resolveWindowsMachinePaths()
  const { stdout } = await execFileAsync(
    resolveWindowsPowerShellExecutable({ machinePaths }),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', buildHiddenFilesScript()],
    { env: { ...trustedCommandEnvironment(process.env, machinePaths), [hiddenFilesFolderVariable]: folder }, windowsHide: true, timeout: 8_000, maxBuffer: 16 * 1024 * 1024 },
  )
  return parseHiddenFiles(stdout)
}

export interface HiddenFilesReaderOptions {
  readonly read?: (folder: string) => Promise<ReadonlySet<string>>
  readonly now?: () => number
}

/** 每问一次要起一个系统程序，所以文件夹没变时一分钟内不重问。没问成的不留。 */
export function createHiddenFilesReader({ read = readHiddenFiles, now = Date.now }: HiddenFilesReaderOptions = {}) {
  const known = new Map<string, { readonly changedAt: number; readonly until: number; readonly names: Promise<ReadonlySet<string>> }>()
  return async function listHiddenFiles(folder: string): Promise<ReadonlySet<string>> {
    const { mtimeMs: changedAt } = await fs.promises.lstat(folder)
    for (const [key, { until }] of known) if (until <= now()) known.delete(key)
    const kept = known.get(folder)
    if (kept?.changedAt === changedAt) return kept.names
    const entry = { changedAt, until: now() + keepMs, names: read(folder) }
    known.set(folder, entry)
    entry.names.catch(() => { if (known.get(folder) === entry) known.delete(folder) })
    return entry.names
  }
}
