import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { trustedCommandEnvironment } from '../../../electron/command-runner'
import { readBoundedFileDigest } from '../../../electron/bounded-file'
import { assertNoReparseComponents } from '../../../electron/safe-local-data'
import { inspectCurrentWindowsProcessHighIntegrity } from '../../../electron/windows-elevation'
import type { Versions } from '../contract'

const exec = promisify(execFile)
const clients = ['claude', 'codex'] as const
type Client = typeof clients[number]

export function readVersion(tool: Client, line: string): string | null | undefined {
  if (line.length > 160 || !/^[^\r\n]+\r?\n$/.test(line)) return undefined
  try {
    const data: unknown = JSON.parse(line)
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 3
        || !('tool' in data) || data.tool !== tool || !('schema' in data) || data.schema !== 1
        || !('version' in data)) return undefined
    const v = data.version
    if (v === null) return null
    if (typeof v !== 'string' || v.split('.').length !== 4
        || !v.split('.').every((s) => /^(0|[1-9]\d{0,4})$/.test(s) && Number(s) <= 65535)) return undefined
    return v
  } catch {
    return undefined
  }
}

// A hint while the authoritative scanner runs. Unknown is never treated as uninstalled.
// The build supplies this digest. No argument, path or environment comes from the web contents.
export function createVersionProbe(nativeDir: string, digest: string): () => Promise<Versions> {
  let running: Promise<Versions> | undefined
  async function inspect(): Promise<Versions> {
    if (process.platform !== 'win32' || !/^[a-f0-9]{64}$/.test(digest) || !path.isAbsolute(nativeDir)) return {}
    if (await inspectCurrentWindowsProcessHighIntegrity() !== false) return {}
    const file = path.join(nativeDir, 'xm-msix-probe.exe')
    assertNoReparseComponents(file, '工具版本检测程序')
    const verified = await readBoundedFileDigest(file, 4 * 1024 * 1024, '工具版本检测程序')
    if (verified.sha256 !== digest) return {}
    const env = trustedCommandEnvironment({ SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR })
    const versions: Partial<Record<Client, string | null>> = {}
    await Promise.all(clients.map(async (tool) => {
      try {
        const result = await exec(file, [tool], {
          cwd: nativeDir, env, windowsHide: true, encoding: 'utf8', timeout: 1800, maxBuffer: 512,
        })
        const version = !result.stderr ? readVersion(tool, result.stdout) : undefined
        if (version !== undefined) versions[tool] = version
      } catch {
        // Fall through to the regular scanner. Never use output from a failed process.
      }
    }))
    return versions
  }
  return () => running ??= inspect().catch(() => ({})).finally(() => { running = undefined })
}
