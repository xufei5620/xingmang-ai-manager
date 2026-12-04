import { describe, expect, it } from 'vitest'
import { diagnosticGroup, diagnosticStateLabel, diagnosticsCountsOf, groupDiagnostics } from './diagnostic-group'

describe('diagnosticGroup', () => {
  it('puts passing items in the 正常 group whatever they are', () => {
    expect(diagnosticGroup({ code: 'XINGMANG_NETWORK', state: 'pass' })).toBe('ok')
    expect(diagnosticGroup({ code: 'CLI_GROK', state: 'pass', details: { installed: true } })).toBe('ok')
  })

  it('treats a missing optional runtime, CLI or the desktop app as optional', () => {
    for (const code of ['RUNTIME_PYTHON', 'RUNTIME_GIT', 'CLI_CLAUDE', 'CLI_GROK', 'CODEX_DESKTOP']) {
      expect(diagnosticGroup({ code, state: 'warn', details: { installed: false } }), code).toBe('optional')
    }
  })

  it('treats Node.js and npm as optional only when the main process lowered them to a warning', () => {
    // 一个命令行工具都没装时主进程把没装的 Node.js、npm 降成「需留意」。
    expect(diagnosticGroup({ code: 'RUNTIME_NODE', state: 'warn', details: { installed: false } })).toBe('optional')
    expect(diagnosticGroup({ code: 'RUNTIME_NPM', state: 'warn', details: { installed: false } })).toBe('optional')
    // 装着但版本太旧之类的「需留意」不算可选。
    expect(diagnosticGroup({ code: 'RUNTIME_NODE', state: 'warn', details: { installed: true } })).toBe('problem')
  })

  it('keeps a missing Node.js or npm, and any other warning, under 需要处理', () => {
    expect(diagnosticGroup({ code: 'RUNTIME_NODE', state: 'fail', details: { installed: false } })).toBe('problem')
    expect(diagnosticGroup({ code: 'RUNTIME_NPM', state: 'fail', details: { installed: false } })).toBe('problem')
    expect(diagnosticGroup({ code: 'PROXY_ENVIRONMENT', state: 'warn' })).toBe('problem')
    expect(diagnosticGroup({ code: 'CERTIFICATE_TRUST', state: 'warn', details: { verdict: 'elevated' } })).toBe('problem')
    // 诊断没说「没装」（读到了却打不开、检测出错）时不当成可选。
    expect(diagnosticGroup({ code: 'CLI_CODEX', state: 'fail' })).toBe('problem')
    expect(diagnosticGroup({ code: 'CLI_CODEX', state: 'warn' })).toBe('problem')
    expect(diagnosticGroup({ code: 'RUNTIME_PYTHON', state: 'error', details: { installed: false } })).toBe('problem')
  })
})

describe('groupDiagnostics', () => {
  it('splits the list into the three groups and keeps the order within each', () => {
    const items = [
      { code: 'CLI_CODEX', state: 'fail' },
      { code: 'RUNTIME_PYTHON', state: 'warn', details: { installed: false } },
      { code: 'PROXY_ENVIRONMENT', state: 'warn' },
      { code: 'CLI_GROK', state: 'warn', details: { installed: false } },
      { code: 'XINGMANG_NETWORK', state: 'pass' },
      { code: 'CERTIFICATE_TRUST', state: 'pass' },
    ]
    const groups = groupDiagnostics(items)
    expect(groups.problem.map((item) => item.code)).toEqual(['CLI_CODEX', 'PROXY_ENVIRONMENT'])
    expect(groups.optional.map((item) => item.code)).toEqual(['RUNTIME_PYTHON', 'CLI_GROK'])
    expect(groups.ok.map((item) => item.code)).toEqual(['XINGMANG_NETWORK', 'CERTIFICATE_TRUST'])
  })
})

describe('groupDiagnostics with the connection settings of tools that are not installed', () => {
  const noSettings = (tool: string) => ({ code: `PROVIDER_${tool}`, state: 'warn', details: { exists: false, hasApiKey: false } })
  const cli = (tool: string, installed: boolean) => ({ code: `CLI_${tool}`, state: installed ? 'pass' : 'warn', details: { installed } })

  it('puts the missing settings of a CLI that is not installed under 可选 instead of 需要处理', () => {
    // 只装了 Claude Code：以前「需要处理」里挂着 Codex CLI、Grok CLI 两行「尚无连接设置」，状态栏却写「环境正常」。
    const groups = groupDiagnostics([
      cli('CLAUDE', true), cli('CODEX', false), cli('GROK', false),
      { code: 'CODEX_DESKTOP', state: 'warn', details: { installed: false } },
      { code: 'PROVIDER_CLAUDE', state: 'pass', details: { exists: true, hasApiKey: true } },
      noSettings('CODEX'), noSettings('GROK'),
    ])
    expect(groups.problem.map((item) => item.code)).toEqual([])
    expect(groups.optional.map((item) => item.code)).toEqual(['CLI_CODEX', 'CLI_GROK', 'CODEX_DESKTOP', 'PROVIDER_CODEX', 'PROVIDER_GROK'])
  })

  it('keeps the missing settings of an installed CLI under 需要处理', () => {
    const groups = groupDiagnostics([cli('GROK', true), noSettings('GROK')])
    expect(groups.problem.map((item) => item.code)).toEqual(['PROVIDER_GROK'])
  })

  it('keeps the Codex settings under 需要处理 while the Codex desktop app, which reads the same settings, is installed', () => {
    const groups = groupDiagnostics([
      cli('CODEX', false),
      { code: 'CODEX_DESKTOP', state: 'pass', details: { installed: true } },
      noSettings('CODEX'),
    ])
    expect(groups.problem.map((item) => item.code)).toEqual(['PROVIDER_CODEX'])
  })

  it('puts the missing Codex settings under 可选 where the computer lists no Codex desktop app at all', () => {
    // Linux 上打不开 Codex 桌面端，主进程不出那一项（Linux 首发盘点 C）：没装 Codex CLI 时这行照旧归「可选」。
    const groups = groupDiagnostics([cli('CODEX', false), noSettings('CODEX')])
    expect(groups.problem.map((item) => item.code)).toEqual([])
    expect(groups.optional.map((item) => item.code)).toEqual(['CLI_CODEX', 'PROVIDER_CODEX'])
  })

  it('keeps half-written settings, and settings of a CLI whose check failed, under 需要处理', () => {
    const groups = groupDiagnostics([
      cli('GROK', false),
      { code: 'PROVIDER_GROK', state: 'fail', details: { exists: true, hasApiKey: false } },
      { code: 'CLI_CODEX', state: 'fail' },
      noSettings('CODEX'),
      { code: 'CODEX_DESKTOP', state: 'warn', details: { installed: false } },
    ])
    expect(groups.problem.map((item) => item.code)).toEqual(['PROVIDER_GROK', 'CLI_CODEX', 'PROVIDER_CODEX'])
  })
})

describe('diagnosticStateLabel', () => {
  it('names the row icon with the three words the old badge used', () => {
    expect(diagnosticStateLabel('pass')).toBe('正常')
    expect(diagnosticStateLabel('warn')).toBe('需留意')
    expect(diagnosticStateLabel('fail')).toBe('待处理')
    expect(diagnosticStateLabel('error')).toBe('待处理')
  })
})

describe('diagnosticsCountsOf', () => {
  it('hands on the check page count of items to handle along with the three states', () => {
    const items = [
      { code: 'XINGMANG_NETWORK', state: 'pass' },
      { code: 'PROXY_ENVIRONMENT', state: 'warn', details: { fix: 'clear-user-proxy', port: 7890 } },
      { code: 'RUNTIME_PYTHON', state: 'warn', details: { installed: false } },
      { code: 'CLI_CODEX', state: 'fail' },
    ]
    expect(diagnosticsCountsOf({ counts: { warn: 2, fail: 1, error: 0 }, items })).toEqual({ warn: 2, fail: 1, error: 0, problem: 2 })
  })
})
