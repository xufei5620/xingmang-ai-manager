import fs from 'node:fs'
import path from 'node:path'
import { aiOutputFolderName } from './ai-output-location'
import { canvasProjectFileExtension } from './canvas-project-file-launch'
import { activeRelocatedFolderPolicy, resolveRelocatedPath } from './relocated-folders'
import { findReparseComponent } from './safe-local-data'
import type { WindowsCliExecutionMode } from './windows-elevation'

type Source = 'userData' | 'output' | 'project'

function localPath(value: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.length > 32_768
    || /^[\\/]{2}|[\0-\x1f]/.test(value) || value.split(/[\\/]/).includes('..')
    || (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')
      || /[. ](?:[\\/]|$)/.test(value)))) throw new Error('历史记录路径无效')
  return path.resolve(value)
}

const xingmangUserDataFolderNames = new Set(['星芒ai管理工具', 'xingmang-ai-manager'])

function isXingmangUserDataFolderName(segment: string): boolean {
  return xingmangUserDataFolderNames.has(segment.toLowerCase())
}

// The general relocation policy also accepts links *inside* a profile. For
// userData, follow links only up to Xingmang's own userData root folder (never
// into children such as realms/, ai-chat/, canvas/, recovery-inbox/, etc.).
// Never give it the output root, realm suffix, project parent tree or file.
function relocationPrefix(file: string, kind: Source, homes: readonly string[]): string | null {
  for (const home of homes) {
    const base = path.resolve(home)
    const relative = path.relative(base, file)
    if (!relative || path.isAbsolute(relative)) continue
    const parts = relative.split(path.sep)
    const first = parts[0].toLowerCase()
    if (first === '..') continue
    if (kind === 'output') {
      const tail = parts.slice(first === 'documents' ? 1 : 0).join(path.sep)
      if (tail !== aiOutputFolderName && tail !== path.join(aiOutputFolderName, 'realms', 'api-account')) return null
      return first === 'documents' ? path.join(base, parts[0]) : base
    }
    if (kind === 'userData') {
      if (first === 'appdata') {
        if (parts.length === 1) return base
        if (/^(roaming|local)$/i.test(parts[1])) {
          if (parts.length > 2) {
            return path.join(base, ...parts.slice(0, isXingmangUserDataFolderName(parts[2]) ? 3 : 2))
          }
          return path.join(base, parts[0])
        }
        if (!/^locallow$/i.test(parts[1]) && isXingmangUserDataFolderName(parts[1])) {
          return path.join(base, ...parts.slice(0, 2))
        }
        return path.join(base, parts[0])
      }
      if (isXingmangUserDataFolderName(parts[0])) {
        return path.join(base, parts[0])
      }
      return base
    }
    if (kind === 'project' && (first === 'desktop' || first === 'documents')) return path.join(base, parts[0])
    return base
  }
  return null
}

function identity(file: string, stats: fs.BigIntStats | undefined): string | null {
  if (!stats) return null
  const id = [stats.dev, stats.ino, stats.mode].join(':')
  if (stats.isSymbolicLink()) return [id, stats.ctimeNs, fs.readlinkSync(file)].join(':')
  if (stats.isFile()) return [id, stats.nlink, stats.size, stats.mtimeNs, stats.ctimeNs].join(':')
  return id
}

/**
 * Only for host-chosen legacy roots and an explicit OS file-open event. Paths
 * stored in a project, media destinations and exports never use this exception.
 * The caller reads the physical path with the original-path guard and retains
 * assertCurrent across async work. A missing root is an empty, pinned source.
 */
export function pinVaultReadPath(
  logicalPath: string, kind: Source, mode: WindowsCliExecutionMode,
): { readonly path: string; assertCurrent(): void } {
  const original = localPath(logicalPath)
  if (kind === 'project' && path.extname(original).toLowerCase() !== canvasProjectFileExtension) {
    throw new Error('画布文件类型无效')
  }
  const policy = process.platform === 'win32' && mode === 'same-user' ? activeRelocatedFolderPolicy() : null
  const prefix = policy && relocationPrefix(original, kind, policy.homeDirectories)
  const pinned = new Map<string, string | null>()

  // Check each direct link target before realpath can hide another junction
  // in it. The target walk is strict and never recurses into a second link.
  function capture(file: string, purpose: 'prefix' | 'target' | 'directory' | 'project'): void {
    const root = path.parse(file).root
    let current = root
    for (const part of file.slice(root.length).split(path.sep)) {
      current = path.join(current, part)
      const stats = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false })
      pinned.set(current, identity(current, stats))
      if (!stats) {
        if (purpose === 'project' || purpose === 'target') throw new Error('历史记录位置不存在')
        break
      }
      if (purpose === 'project' && current === file) {
        if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) throw new Error('画布文件必须是单链接普通文件')
      } else if (stats.isSymbolicLink()) {
        if (purpose === 'prefix') capture(localPath(fs.readlinkSync(current)), 'target')
        // findReparseComponent recognizes macOS system aliases such as /var.
        else if (process.platform !== 'darwin') throw new Error('历史记录路径不能经过链接')
      } else if (!stats.isDirectory()) throw new Error('历史记录位置必须是普通文件夹')
    }
    if (purpose !== 'prefix' && findReparseComponent(file)) throw new Error('历史记录路径无效')
  }

  if (prefix) capture(prefix, 'prefix')
  const physical = prefix ? path.join(resolveRelocatedPath(prefix, policy), path.relative(prefix, original)) : original
  capture(physical, kind === 'project' ? 'project' : 'directory')

  // This guard also runs for every bounded read chunk. Avoid re-resolving
  // trusted links or repeating a full realpath walk per component per chunk.
  function assertCurrent(): void {
    if (prefix && activeRelocatedFolderPolicy() !== policy) throw new Error('历史记录访问权限已变化')
    for (const [component, expected] of pinned) {
      const stats = fs.lstatSync(component, { bigint: true, throwIfNoEntry: false })
      if (identity(component, stats) !== expected) throw new Error('历史记录位置已变化')
    }
  }
  assertCurrent()
  return Object.freeze({ path: physical, assertCurrent })
}
