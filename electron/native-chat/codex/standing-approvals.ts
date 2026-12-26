import fs from 'node:fs'
import path from 'node:path'
import { readBoundedUtf8FileSync } from '../../bounded-file'
import { resolveWindowsMachinePaths } from '../../windows-machine-paths'

const maxBytes = 1024 * 1024
const maxFiles = 200

function missing(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Rules are a small programming language. Whatever is not plainly a question or a ban counts as a yes. */
export function rulesAllowCommands(source: string): boolean {
  const text = source.replace(/#.*$/gm, '')
  if (/["']allow["']/i.test(text)) return true
  const rules = text.match(/\bprefix_rule\b/g)?.length ?? 0
  const limits = text.match(/\bdecision\s*=\s*(["'])(?:prompt|forbidden)\1/g)?.length ?? 0
  // Without a decision, the rule allows.
  return rules > limits
}

/** Moved home folders and other spellings of a path must not hide that two are the same. */
function realFolder(folder: string): string {
  try { return fs.realpathSync.native(folder) } catch { return path.resolve(folder) }
}

function realPlace(folder: string): string {
  return process.platform === 'linux' ? realFolder(folder) : realFolder(folder).toLowerCase()
}

function systemCodexFolder(): string {
  return process.platform === 'win32' ? path.join(resolveWindowsMachinePaths().programData, 'OpenAI', 'Codex') : '/etc/codex'
}

function above(folder: string): string[] {
  const found = []
  for (let place = path.resolve(folder); place !== path.dirname(place); place = path.dirname(place)) found.push(place)
  return found
}

/**
 * Whether Codex holds a "do not ask again" of the customer. Such a command
 * runs outside the sandbox without a question, whatever we ask for, and the
 * app server has no switch to leave those rules out. `systemFolder` is where
 * whoever looks after this computer keeps rules for everybody.
 */
export function hasStandingCodexApprovals(
  codexHome: string, projectFolder: string, userHome: string, systemFolder: string | null = systemCodexFolder(),
): boolean {
  const own = realPlace(userHome)
  // The settings of a project may lie in any folder above it. Those in the home
  // directory are the customer's own, and apply only if they are `codexHome`.
  const projects = [...new Set([projectFolder, realFolder(projectFolder)].flatMap(above))].filter(folder => realPlace(folder) !== own)
  const folders = [codexHome, ...projects.map(folder => path.join(folder, '.codex')), ...(systemFolder ? [systemFolder] : [])]
  return folders.some(folder => {
    try {
      const names = fs.readdirSync(path.join(folder, 'rules')).filter(name => name.endsWith('.rules'))
      return names.length > maxFiles || names.some(name =>
        rulesAllowCommands(readBoundedUtf8FileSync(path.join(folder, 'rules', name), maxBytes, 'Codex 规则')))
    } catch (error) {
      return !missing(error)
    }
  })
}
