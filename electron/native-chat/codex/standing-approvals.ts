import fs from 'node:fs'
import path from 'node:path'
import { readBoundedUtf8FileSync } from '../../bounded-file'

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

export function configAllowsTools(source: string): boolean {
  return /approval_mode\s*["']?\s*=\s*["']{1,3}approve/i.test(source.replace(/^\s*#.*$/gm, ''))
}

/**
 * Whether Codex holds a "do not ask again" of the customer. Such a command
 * runs outside the sandbox without a question, whatever we ask for, and the
 * app server has no switch to leave those rules out.
 */
export function hasStandingCodexApprovals(codexHome: string, projectFolder: string, userHome: string): boolean {
  const folders = [codexHome]
  // The settings of a project may lie in any folder above it. Those in the home
  // directory are the customer's own, and apply only if they are `codexHome`.
  for (let folder = path.resolve(projectFolder); folder !== path.dirname(folder); folder = path.dirname(folder)) {
    if (folder !== path.resolve(userHome)) folders.push(path.join(folder, '.codex'))
  }
  return folders.some(folder => {
    try {
      if (configAllowsTools(readBoundedUtf8FileSync(path.join(folder, 'config.toml'), maxBytes, 'Codex 配置'))) return true
    } catch (error) {
      if (!missing(error)) return true
    }
    try {
      const names = fs.readdirSync(path.join(folder, 'rules')).filter(name => name.endsWith('.rules'))
      return names.length > maxFiles || names.some(name =>
        rulesAllowCommands(readBoundedUtf8FileSync(path.join(folder, 'rules', name), maxBytes, 'Codex 规则')))
    } catch (error) {
      return !missing(error)
    }
  })
}
