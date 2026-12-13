import { describe, expect, it } from 'vitest'
import { healthSupportDraft } from './support-draft'

describe('support draft', () => {
  const optional = [
    { code: 'CLI_CLAUDE', title: 'Claude Code', state: 'warn', details: { installed: false } },
    { code: 'RUNTIME_PYTHON', title: 'Python', state: 'warn', details: { installed: false } },
    { code: 'PROVIDER_CLAUDE', title: 'Claude Code 连接设置', state: 'warn', details: { exists: false } },
    { code: 'CLI_GROK', title: 'Grok CLI', state: 'pass', details: { installed: true } },
    { code: 'PROVIDER_GROK', title: 'Grok CLI 连接设置', state: 'warn', details: { exists: false } },
  ]
  const unused = { name: 'Grok CLI', result: { ok: false, layer: 'unconfigured' as const } }

  it('does not call optional absences or unused connections faults, or claim successful use', () => {
    const draft = healthSupportDraft(optional, [unused])
    expect(draft).not.toMatch(/异常|Claude|Grok|Python|均显示正常/)
    expect(draft).toContain('未发现需要处理')
  })

  it('keeps required missing tools, real errors and incomplete checks without paths or secrets', () => {
    const secret = 'sk-fixturesecret000000000000000000000'
    const failed = { ok: false, layer: 'credential' as const, summary: secret, detail: '/home/fixture/key' }
    const draft = healthSupportDraft([
      ...optional,
      { code: 'RUNTIME_NODE', title: 'Node.js', state: 'fail', details: { installed: false } },
      { code: 'PROVIDER_CODEX', title: 'Codex 连接设置', state: 'fail', details: { exists: false } },
      { code: 'RUNTIME_GIT', title: 'Git ' + secret + ' C:\\Users\\fixture\\private', state: 'error', details: { installed: false } },
    ], [unused, { name: 'Claude Code', result: failed }, { name: 'WorkBuddy', result: null }])
    for (const item of ['Node.js', 'Codex 连接设置', 'Git', 'Claude Code', '密钥', 'WorkBuddy', '未完成']) expect(draft).toContain(item)
    expect(draft).not.toMatch(/fixture|private|Users|sk-|Python|Grok/)
  })
})
