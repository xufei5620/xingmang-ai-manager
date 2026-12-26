import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hasStandingCodexApprovals, rulesAllowCommands } from './standing-approvals'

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

  it('looks at the Codex directory and above the project, but not at another Codex directory in the home folder', () => {
    const f = folders()
    const allow = 'prefix_rule(pattern=["touch"])'
    expect(hasStandingCodexApprovals(f.codexHome, f.project, f.home, null)).toBe(false)
    f.write(path.join(f.codexHome, 'rules', 'default.rules'), allow)
    expect(hasStandingCodexApprovals(f.codexHome, f.project, f.home, null)).toBe(true)
    const other = path.join(f.home, 'private')
    expect(hasStandingCodexApprovals(other, f.project, f.home, null)).toBe(false)
    f.write(path.join(f.home, 'work', '.codex', 'rules', 'a.rules'), allow)
    expect(hasStandingCodexApprovals(other, f.project, f.home, null)).toBe(true)
  })

  it('does not promise anything about files that it cannot read', () => {
    const f = folders()
    fs.mkdirSync(path.join(f.codexHome, 'rules', 'a.rules'), { recursive: true })
    expect(hasStandingCodexApprovals(f.codexHome, f.project, f.home, null)).toBe(true)
  })

  it('knows the home directory by another name, and counts the rules of whoever looks after the computer', () => {
    const f = folders()
    const allow = 'prefix_rule(pattern=["touch"])'
    f.write(path.join(f.codexHome, 'rules', 'default.rules'), allow)
    const link = path.join(f.home, 'link')
    fs.symlinkSync(f.home, link, process.platform === 'win32' ? 'junction' : 'dir')
    const other = path.join(f.home, 'private')
    expect(hasStandingCodexApprovals(other, path.join(link, 'work', 'project'), f.home, null)).toBe(false)
    expect(hasStandingCodexApprovals(other, f.project, link, null)).toBe(false)
    const system = path.join(f.home, 'system')
    expect(hasStandingCodexApprovals(other, f.project, f.home, system)).toBe(false)
    f.write(path.join(system, 'rules', 'all.rules'), allow)
    expect(hasStandingCodexApprovals(other, f.project, f.home, system)).toBe(true)
  })
})
