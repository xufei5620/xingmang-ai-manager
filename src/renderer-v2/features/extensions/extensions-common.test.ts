import { describe, expect, it, vi } from 'vitest'
import { submitMcpInstall, mcpCopyOffered, mcpNameTakenIn, parseHttpHeaders } from './extensions-common'
import type { V2Bridge } from '../../types'

type Snapshot = Awaited<ReturnType<V2Bridge['listProviderExtensions']>>

function snapshot(provider: Snapshot['provider'], items: Array<{ id: string; scope: 'user' | 'project'; kind?: 'mcp' | 'skill' }>): Snapshot {
  return {
    provider,
    checkedAt: '2026-10-26T00:00:00.000Z',
    capabilities: {
      mcp: { list: true, reason: null },
      skill: { list: true, reason: null },
      plugin: { list: true, reason: null },
    },
    warnings: [],
    items: items.map((item) => ({
      provider,
      kind: item.kind ?? 'mcp',
      id: item.id,
      name: item.id,
      description: '',
      installed: true,
      enabled: true,
      scope: item.scope,
      currentVersion: null,
      latestVersion: null,
      source: { kind: 'source-unknown', locator: null, reference: null },
      update: { state: 'unsupported', reason: '', checkedAt: null },
      operations: { install: false, uninstall: true, enable: false, disable: false, update: false },
    })),
  }
}

describe('parseHttpHeaders', () => {
  it('reads one "name: value" per line or a JSON object, trimming values', () => {
    expect(parseHttpHeaders('')).toEqual({})
    expect(parseHttpHeaders('Authorization: Bearer a:b\n\n  X-Region:cn  ')).toEqual({ Authorization: 'Bearer a:b', 'X-Region': 'cn' })
    expect(parseHttpHeaders('{"X-Api-Key": " k "}')).toEqual({ 'X-Api-Key': 'k' })
  })

  it('explains the format when a line has no name, an empty value or a bad name', () => {
    for (const text of ['Bearer abc', 'Authorization:', 'Bad Name: x', '-H: x', '{"X": 1}', '{oops']) {
      expect(() => parseHttpHeaders(text)).toThrow('请求头每行一个，格式为「名称: 值」')
    }
  })
})

describe('mcpNameTakenIn', () => {
  it('lists the other tools that already have the name, so their own entry is never replaced', async () => {
    const listProviderExtensions = vi.fn(async (provider: Snapshot['provider']) => {
      if (provider === 'codex') return snapshot('codex', [{ id: 'github', scope: 'project' }])
      if (provider === 'grok') return snapshot('grok', [{ id: 'github', scope: 'project' }, { id: 'docs', scope: 'user', kind: 'skill' }])
      throw new Error('列表读不到')
    })
    const api: Pick<V2Bridge, 'listProviderExtensions'> = { listProviderExtensions }

    // Codex 不分层：项目里同名的会盖住全局那条。Grok 只看要装进去的那一层。任一目标读不到都不能假定为空。
    await expect(mcpNameTakenIn(api, ['claude', 'codex', 'grok'], 'github', 'user')).rejects.toThrow('Claude Code')
    expect(await mcpNameTakenIn(api, ['codex', 'grok'], 'github', 'user')).toEqual(['codex'])
    expect(await mcpNameTakenIn(api, ['codex', 'grok'], 'github', 'project')).toEqual(['codex', 'grok'])
    expect(await mcpNameTakenIn(api, ['grok'], 'docs', 'user')).toEqual([])
    expect(await mcpNameTakenIn(api, [], 'github', 'user')).toEqual([])
  })
})

describe('mcpCopyOffered', () => {
  const [item] = snapshot('claude', [{ id: 'docs', scope: 'user' }]).items

  it('offers copying only for a Claude Code or Codex connection the customer added globally', () => {
    expect(mcpCopyOffered('claude', item)).toBe(true)
    expect(mcpCopyOffered('codex', { ...item, provider: 'codex' })).toBe(true)
    // Grok 的列表不带环境变量和请求头，主进程读不全，搬过去会少一截。
    expect(mcpCopyOffered('grok', { ...item, provider: 'grok' })).toBe(false)
  })

  it('leaves out project connections, built-in ones and anything that is not a connection', () => {
    // 项目里的连接常跟着仓库走，搬进别的工具的项目配置等于把密钥写进仓库文件。
    expect(mcpCopyOffered('claude', { ...item, scope: 'project' })).toBe(false)
    expect(mcpCopyOffered('claude', { ...item, scope: 'local' })).toBe(false)
    expect(mcpCopyOffered('claude', { ...item, operations: { ...item.operations, uninstall: false } })).toBe(false)
    expect(mcpCopyOffered('claude', { ...item, installed: false })).toBe(false)
    expect(mcpCopyOffered('claude', { ...item, kind: 'skill' })).toBe(false)
  })
})

describe('custom connection safety', () => {
  it('refuses stale, partial or mismatched target lists even when empty', async () => {
    const current = snapshot('claude', [])
    for (const result of [snapshot('codex', []), { ...current, warnings: ['MCP 配置读取失败'] },
      { ...current, capabilities: { ...current.capabilities, mcp: { list: false, reason: '无法读取' } } }]) {
      await expect(mcpNameTakenIn({ listProviderExtensions: async () => result }, ['claude'], 'new', 'user')).rejects.toThrow('Claude Code')
    }
  })
  it('never submits a downgraded bearer or OAuth configuration', async () => {
    const api = { addMcpServer: vi.fn(), mutateProviderExtension: vi.fn() }
    for (const advanced of [{ bearerTokenEnvVar: 'EXAMPLE_TOKEN' }, { oauthResource: 'files' }, { oauthClientId: 'desk' }]) {
      await expect(submitMcpInstall(api, 'claude', 'test', { type: 'http', url: 'https://example.test' }, 'user', advanced)).rejects.toThrow('认证')
    }
    expect(api.mutateProviderExtension).not.toHaveBeenCalled()
  })
})
