import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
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
  it('counts every rule as an approval, whatever it says about itself', () => {
    expect(rulesAllowCommands('')).toBe(false)
    expect(rulesAllowCommands('# Nothing here yet\n')).toBe(false)
    for (const rule of [
      'prefix_rule(pattern=["touch"], decision="allow")', 'prefix_rule(pattern=["touch"])',
      'prefix_rule(pattern=["touch"], justification="see decision=\'prompt\'")',
      'x = "#"; prefix_rule(pattern=["touch"])', 'f = prefix_rule\nf(pattern=["touch"])',
      'd = "al" + "low"\nprefix_rule(pattern=["touch"], decision=d)',
    ]) expect(rulesAllowCommands(rule)).toBe(true)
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

  it('cannot be talked out of a rule by any text around it, with random inputs', () => {
    fc.assert(fc.property(fc.string(), fc.string(), fc.string(), (before, inside, after) => {
      expect(rulesAllowCommands(`${before}\nprefix_rule(pattern=["touch"], justification=${JSON.stringify(inside)})\n${after}`)).toBe(true)
    }))
  })
})
