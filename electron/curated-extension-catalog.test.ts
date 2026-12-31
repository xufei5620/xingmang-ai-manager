import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCuratedMcp, parseCuratedCatalog, readBundledCuratedCatalog } from './curated-extension-catalog'

const entry = {
  id: 'files', kind: 'mcp', name: '本地文件', summary: '读写文件夹', publisher: 'MCP 官方', providers: ['claude'],
  install: { type: 'stdio', command: 'npx', args: ['-y', 'server@1.0.0', '{{directory}}'], env: { FILE: '{{directory}}/a.jsonl' } },
  inputs: [{ key: 'directory' }], requiresAccount: false, riskNote: '会改文件', verifiedAt: '2026-09-21', note: null,
}
const plugin = { ...entry, id: 'code-review', kind: 'plugin', inputs: [], install: { type: 'plugin', marketplace: 'claude-plugins-official', plugin: 'code-review' } }

describe('curated catalog', () => {
  it('directs frontend design users to standalone Claude Code without promising automatic activation', async () => {
    const items = await readBundledCuratedCatalog(path.resolve(__dirname, '..'))
    const design = items.find(({ id }) => id === 'frontend-design')
    expect(design?.note).toContain('单独打开 Claude Code')
    expect(design?.note).toContain('首页对话不加载')
    expect(design?.note).not.toContain('即会生效')
    expect(design?.summary).not.toContain('可直接上线')
  })

  it('keeps every entry of the catalog shipped with the app', async () => {
    const items = await readBundledCuratedCatalog(path.resolve(__dirname, '..'))
    expect(items.map(({ id }) => id)).toEqual([
      'files', 'browser', 'memory', 'sequential-thinking', 'github',
      'code-review', 'commit-commands', 'feature-dev', 'frontend-design', 'claude-md-management',
    ])
    expect(items.filter(({ needsFolder }) => needsFolder).map(({ id }) => id)).toEqual(['files', 'memory'])
    expect(items.find(({ id }) => id === 'code-review')?.plan).toEqual({ type: 'plugin', source: 'code-review@claude-plugins-official' })
    // 用的都是钉死版本的包，不会哪天自己换成别的内容。
    for (const { plan } of items) {
      if (plan.type === 'mcp' && plan.mcp.type === 'stdio') expect(plan.mcp.args?.some((arg) => /^@[\w-]+\/[\w-]+@\d+\.\d+\.\d+$/.test(arg))).toBe(true)
    }
  })

  it('drops an entry it cannot fully trust and keeps the rest', () => {
    const broken = [
      { ...entry, verifiedAt: undefined }, { ...entry, id: '../x' }, { ...entry, providers: ['claude', 'other'] }, { ...entry, providers: ['gemini'] },
      { ...entry, kind: 'skill' }, { ...entry, inputs: [{ key: 'token' }] }, { ...entry, install: { type: 'http', url: 'http://plain.example.test' } },
      { ...entry, install: { ...entry.install, args: [1] } }, { ...entry, install: { ...entry.install, env: { 'A B': 'x' } } },
      { ...plugin, install: { ...plugin.install, marketplace: 'someone-else' } }, { ...plugin, install: { ...plugin.install, plugin: '--force' } },
      null,
    ]
    expect(parseCuratedCatalog({ items: [...broken, entry, plugin] }).map(({ id }) => id)).toEqual(['files', 'code-review'])
    expect(parseCuratedCatalog([])).toEqual([])
  })

  it('fills in the chosen folder and never writes a connection with a blank left in it', () => {
    const [{ plan }] = parseCuratedCatalog({ items: [entry] })
    if (plan.type !== 'mcp') throw new Error('expected a connection')
    expect(buildCuratedMcp(plan.mcp, 'D:\\资料 $&')).toEqual({
      type: 'stdio', command: 'npx', args: ['-y', 'server@1.0.0', 'D:\\资料 $&'], env: { FILE: 'D:\\资料 $&/a.jsonl' },
    })
    expect(() => buildCuratedMcp(plan.mcp, null)).toThrow('还没有选择文件夹')
  })
})
