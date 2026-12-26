import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configAllowsTools, hasStandingCodexApprovals, rulesAllowCommands } from './standing-approvals'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function folders() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-standing-')))
  roots.push(home)
  const codexHome = path.join(home, '.codex')
  const project = path.join(home, 'work', 'project')
  fs.mkdirSync(project, { recursive: true })
  function write(file: string, text: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  return { home, codexHome, project, write }
}

describe('standing Codex approvals', () => {
  it('counts every rule that is not plainly a question or a ban as an approval', () => {
    expect(rulesAllowCommands('')).toBe(false)
    expect(rulesAllowCommands('# prefix_rule(pattern=["rm"], decision="allow")')).toBe(false)
    expect(rulesAllowCommands('prefix_rule(pattern=["rm"], decision="prompt")')).toBe(false)
    expect(rulesAllowCommands("prefix_rule(pattern=['rm'], decision = 'forbidden')")).toBe(false)
    expect(rulesAllowCommands('prefix_rule(pattern=["touch"], decision="allow")')).toBe(true)
    expect(rulesAllowCommands('prefix_rule(pattern=["touch"])')).toBe(true)
    expect(rulesAllowCommands('d = "al" + "low"\nprefix_rule(pattern=["touch"], decision=d)')).toBe(true)
  })

  it('finds approved connector tools', () => {
    expect(configAllowsTools('approval_policy = "on-request"')).toBe(false)
    expect(configAllowsTools('[mcp_servers.x.tools.write]\napproval_mode = "approve"')).toBe(true)
    expect(configAllowsTools('mcp_servers = { x = { default_tools_approval_mode = \'approve\' } }')).toBe(true)
  })

  it('looks at the Codex directory and above the project, but not at another Codex directory in the home folder', () => {
    const f = folders()
    const allow = 'prefix_rule(pattern=["touch"])'
    expect(hasStandingCodexApprovals(f.codexHome, f.project, f.home)).toBe(false)
    f.write(path.join(f.codexHome, 'rules', 'default.rules'), allow)
    expect(hasStandingCodexApprovals(f.codexHome, f.project, f.home)).toBe(true)
    const other = path.join(f.home, 'private')
    expect(hasStandingCodexApprovals(other, f.project, f.home)).toBe(false)
    f.write(path.join(f.home, 'work', '.codex', 'rules', 'a.rules'), allow)
    expect(hasStandingCodexApprovals(other, f.project, f.home)).toBe(true)
  })

  it('does not promise anything about files that it cannot read', () => {
    const f = folders()
    fs.mkdirSync(path.join(f.codexHome, 'config.toml'), { recursive: true })
    expect(hasStandingCodexApprovals(f.codexHome, f.project, f.home)).toBe(true)
  })
})
