import { describe, expect, it } from 'vitest'
import type { DiagnosticItem } from '../diagnostics'
import { presentCheckItems } from './check-presentation'

function item(code: string, state: DiagnosticItem['state'], details: DiagnosticItem['details']): DiagnosticItem {
  return { code, title: code, state, summary: code, durationMs: 1, details }
}

function tool(code: string, installed: boolean): DiagnosticItem {
  return item(code, installed ? 'pass' : 'warn', { installed })
}

const noConfig = ['CLAUDE', 'CODEX', 'GROK'].map((name) => item(`PROVIDER_${name}`, 'warn', { exists: false }))
const machine = { platform: 'win32', arch: 'x64' } as const

function issuesOf(items: DiagnosticItem[]): string[] {
  return presentCheckItems([...items, ...noConfig], machine).issues.map(({ title }) => title)
}

describe('presentCheckItems', () => {
  it('does not count the missing settings of a tool that is not installed as a problem', () => {
    const items = [tool('CLI_CLAUDE', false), tool('CLI_CODEX', false), tool('CLI_GROK', false), tool('CODEX_DESKTOP', false)]
    expect(issuesOf(items)).toEqual([])
    expect(presentCheckItems([...items, ...noConfig], machine).optional.map(({ id }) => id)).toEqual(['claude', 'codex', 'grok', 'codex-desktop'])
  })

  it('still reports missing settings once a tool that reads them is installed or could not be checked', () => {
    expect(issuesOf([tool('CLI_CLAUDE', true), tool('CLI_CODEX', false), tool('CLI_GROK', false), tool('CODEX_DESKTOP', true)]))
      .toHaveLength(2)
    expect(issuesOf([item('CLI_GROK', 'warn', {})])).toContain('PROVIDER_GROK')
  })

  it('reports broken settings even for a tool that is not installed', () => {
    const broken = item('PROVIDER_CLAUDE', 'fail', { exists: true })
    expect(presentCheckItems([tool('CLI_CLAUDE', false), broken], machine).issues).toHaveLength(1)
  })
})
