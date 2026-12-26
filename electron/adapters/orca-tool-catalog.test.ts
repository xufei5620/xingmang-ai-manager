import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  buildOrcaToolCatalog,
  resolveOrcaToolBinding,
  type OrcaToolHostStatus,
} from './orca-tool-catalog'

describe('Orca tool catalog', () => {
  it('preserves upstream order and separates the Claude wrapper from direct bindings', () => {
    const ids = ['grok', 'openclaude', 'claude-agent-teams', 'claude', 'dsh', 'antigravity', 'codex']
    const catalog = buildOrcaToolCatalog(ids.map(id => ({ id, label: id })), new Map())
    expect(catalog.map(tool => tool.id)).toEqual(ids)
    expect(catalog.find(tool => tool.id === 'claude-agent-teams')).toMatchObject({
      kind: 'related', relatedTo: 'claude',
    })
    expect(ids.map(id => resolveOrcaToolBinding(catalog, id))).toEqual([
      'grok', null, null, 'claude', 'dsh', 'antigravity', 'codex',
    ])
    expect(resolveOrcaToolBinding([], 'codex')).toBeNull()
  })

  it('preserves separate host observations and omits only fully unsupported surfaces and retired Gemini', () => {
    const source = ['kiro', 'opencode', 'future-agent', 'cursor', 'gemini', 'claude-agent-teams', 'pi']
      .map(id => ({ id, label: id }))
    const status = new Map<string, OrcaToolHostStatus>([
      ['kiro', { terminal: 'not-installed', chat: 'available' }],
      ['opencode', { terminal: 'available', chat: 'unsupported' }],
      ['cursor', { terminal: 'not-installed', chat: 'not-installed' }],
      ['gemini', { terminal: 'available', chat: 'available' }],
      ['claude-agent-teams', { terminal: 'unsupported', chat: 'unsupported' }],
      ['pi', { terminal: 'disabled', chat: 'unknown' }],
    ])
    const catalog = buildOrcaToolCatalog(source, status)
    expect(catalog.map(tool => [tool.id, tool.terminal, tool.chat])).toEqual([
      ['kiro', 'not-installed', 'available'],
      ['opencode', 'available', 'unsupported'],
      ['future-agent', 'unknown', 'unknown'],
      ['cursor', 'not-installed', 'not-installed'],
      ['pi', 'disabled', 'unknown'],
    ])
    expect(catalog.every(tool => tool.kind === 'more')).toBe(true)
    expect(resolveOrcaToolBinding(catalog, 'gemini')).toBeNull()
  })

  it('never binds a search or executable alias, a lookalike ID, or a host-only observation', () => {
    const source = [
      { id: 'reasonix', label: 'DeepSeek Harness', searchAliases: ['deepseek', 'dsh'] },
      { id: 'codebuddy', label: 'WorkBuddy', cmd: 'cbc' },
      { id: 'opencode2', label: 'OpenCode 2', installable: true },
      { id: 'dsh', label: 'DeepSeek Harness', cmd: 'dsh-tui', installable: false },
    ]
    const catalog = buildOrcaToolCatalog(source, new Map<string, OrcaToolHostStatus>([
      ['codex', { terminal: 'available', chat: 'available' }],
    ]))
    expect(catalog.map(tool => tool.kind)).toEqual(['more', 'more', 'more', 'bindable'])
    for (const id of ['reasonix', 'codebuddy', 'opencode2', 'dsh-tui', 'dst', 'deepseek', 'agy', 'codex', 'DSH', ' dsh', { id: 'dsh' }]) {
      expect(resolveOrcaToolBinding(catalog, id)).toBeNull()
    }
    expect(resolveOrcaToolBinding(catalog, 'dsh')).toBe('dsh')
  })

  it('keeps only public fields and never accepts an external tool as a binding with random inputs', () => {
    fc.assert(fc.property(fc.string(), fc.string(), (alias, secret) => {
      const source = {
        id: 'kimi', label: 'Kimi', cmd: alias, searchAliases: [alias], env: { token: secret },
        kind: 'bindable', bindingId: 'codex', accountSource: 'xingmang', apiKey: secret,
      }
      const status = { terminal: 'available', chat: 'unknown', command: alias, authorization: secret } as const
      const catalog = buildOrcaToolCatalog([source], new Map([['kimi', status]]))
      expect(catalog).toStrictEqual([{
        id: 'kimi', label: 'Kimi', terminal: 'available', chat: 'unknown',
        kind: 'more', accountSource: 'tool', billingNotice: '使用该工具自己的账号，不扣星芒余额',
      }])
      expect(resolveOrcaToolBinding(catalog, 'kimi')).toBeNull()
    }))
  })
})
