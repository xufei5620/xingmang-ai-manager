import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActiveProviderId } from '../../catalog'
import type { McpServerDto, SkillDto } from '../../codex-extensions'
import { parseCuratedCatalog } from '../../curated-extension-catalog'
import type { ProviderExtensionItem, ProviderExtensionMutation, ProviderExtensionsSnapshot } from '../../provider-extensions'
import type { SkillsDomainEvent, SkillsOverview } from '../../ui-bridge/core/skills-contract'
import { skillsDomain } from '../../ui-bridge/domains/skills'
import { createDomainFixture, deferred } from './domain-fixture.test-support'
import { createSkillsRuntime, describeSkillFailure, isTooBroadFolder, listSkillsForChat, type SkillsDependencies } from './skills'
import { buildSkillsTable, summarizeToolResults } from './skills-model'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: {}, app: { getAppPath: () => process.cwd() }, dialog: {} }))

const common = { publisher: '官方', riskNote: '请留意', verifiedAt: '2026-09-21', note: null, summary: '说明', requiresAccount: false, inputs: [] }
const catalog = parseCuratedCatalog({
  items: [
    { ...common, id: 'files', kind: 'mcp', name: '本地文件', providers: ['claude', 'codex', 'grok'], inputs: [{ key: 'directory' }], install: { type: 'stdio', command: 'npx', args: ['-y', 'server', '{{directory}}'], env: {} } },
    { ...common, id: 'github', kind: 'mcp', name: 'GitHub', providers: ['claude', 'codex', 'grok'], requiresAccount: true, install: { type: 'http', url: 'https://mcp.example.test/' } },
    { ...common, id: 'code-review', kind: 'plugin', name: '代码审查', providers: ['claude'], note: '在命令列表里能看到', install: { type: 'plugin', marketplace: 'claude-plugins-official', plugin: 'code-review' } },
  ],
})

function extension(provider: ActiveProviderId, kind: ProviderExtensionItem['kind'], id: string, overrides: Partial<ProviderExtensionItem> = {}): ProviderExtensionItem {
  return {
    provider, kind, id, name: id, description: `${id} 说明`, installed: true, enabled: true, scope: 'user', currentVersion: null, latestVersion: null,
    source: { kind: 'local', locator: null, reference: null }, update: { state: 'unsupported', reason: '', checkedAt: null },
    operations: { install: true, uninstall: true, enable: true, disable: true, update: false },
    ...overrides,
  } as ProviderExtensionItem
}

function snapshot(provider: ActiveProviderId, items: ProviderExtensionItem[], unreadable: Array<'mcp' | 'plugin' | 'skill'> = []): ProviderExtensionsSnapshot {
  const capability = (kind: 'mcp' | 'plugin' | 'skill') => ({ list: !unreadable.includes(kind), reason: null })
  return { provider, checkedAt: '', capabilities: { mcp: capability('mcp'), plugin: capability('plugin'), skill: capability('skill') }, items, warnings: [] }
}

const skillPath = path.resolve('/home/demo/.agents/skills/report/SKILL.md')
const nativeSkill: SkillDto = { id: skillPath, name: 'report', description: '写周报', path: skillPath, scope: 'user', source: 'agents', enabled: true, managed: true }
const allTools = { providers: ['claude', 'codex', 'grok'], pluginProviders: ['claude', 'codex', 'grok'] } as const

function createFixture(overrides: {
  lists?: Partial<Record<ActiveProviderId, () => Promise<ProviderExtensionsSnapshot>>>
  mutate?: (input: ProviderExtensionMutation) => Promise<unknown>
  dependencies?: Partial<SkillsDependencies>
  now?: () => number
  repositoryRoot?: () => string | null
} = {}) {
  const lists: Record<ActiveProviderId, () => Promise<ProviderExtensionsSnapshot>> = {
    claude: async () => snapshot('claude', [extension('claude', 'mcp', 'github', { operations: { install: true, uninstall: true, enable: false, disable: false, update: false } })]),
    codex: async () => snapshot('codex', [extension('codex', 'skill', skillPath, { name: 'report' })]),
    grok: async () => snapshot('grok', []),
    ...overrides.lists,
  }
  const mutate = vi.fn(overrides.mutate ?? (async () => undefined))
  const classicMutation = vi.fn((input: ProviderExtensionMutation) => mutate(input))
  const codex = {
    listMcpServers: vi.fn(async (): Promise<Pick<McpServerDto, 'name' | 'enabled' | 'origin' | 'url'>[]> => []),
    addMcpServer: vi.fn(async () => []), removeMcpServer: vi.fn(async () => []), listSkills: vi.fn(async () => [nativeSkill]),
    importSkill: vi.fn(async () => []), setSkillEnabled: vi.fn(async () => ({ skills: [] })), uninstallSkill: vi.fn(async () => ({ skills: [], trashPath: '' })),
    setPluginEnabled: vi.fn(async () => ({})),
  }
  const discardArchives = vi.fn(async () => undefined)
  const dependencies: SkillsDependencies = {
    readCatalog: async () => catalog,
    readTools: async () => allTools,
    chooseFolder: async () => path.resolve('/home/demo/资料'),
    chooseArchive: async () => path.resolve('/home/demo/skill.zip'),
    extractArchive: async () => path.resolve('/data/skill-archives/x/skill'),
    discardArchives,
    homeDirectory: () => path.resolve('/home/demo'),
    ...overrides.dependencies,
  }
  const list = vi.fn((provider: ActiveProviderId) => lists[provider]())
  const fixture = createDomainFixture({
    definition: skillsDomain,
    parts: { hostOptions: { extensionService: codex, providerExtensionService: { list, mutate: classicMutation, applyMutation: mutate, getRepositoryRoot: overrides.repositoryRoot ?? (() => null) } } as never },
    create: (environment) => createSkillsRuntime(environment, dependencies, overrides.now),
  })
  const events = () => fixture.events() as SkillsDomainEvent[]
  const latest = (): SkillsOverview => events().flatMap((event) => (event.type === 'changed' ? [event.overview] : [])).at(-1)!
  return {
    ...fixture, codex, mutate, classicMutation, list, discardArchives, lists, latest,
    finished: () => events().filter((event) => event.type === 'finished'),
    item: (name: string) => latest().items.find((entry) => entry.name === name)!,
    async open() {
      await fixture.call('getOverview')
      await vi.waitFor(() => expect(events().length).toBeGreaterThan(0))
    },
  }
}

describe('skills table', () => {
  it('keeps the full description of a skill and marks one that is too long', () => {
    const summaryOf = (description: string) => buildSkillsTable(
      { claude: { snapshot: snapshot('claude', [extension('claude', 'skill', 'report', { description })]) } }, [], allTools,
    ).items[0].summary
    const full = '说明'.repeat(512)
    expect(summaryOf(full)).toBe(full)
    const cut = summaryOf('长'.repeat(5000))
    expect(cut).toHaveLength(2000)
    expect(cut.endsWith('…')).toBe(true)
  })

  it('merges the same plugin across tools and says where each one can still be added', () => {
    const table = buildSkillsTable({
      claude: { snapshot: snapshot('claude', [extension('claude', 'mcp', 'github'), extension('claude', 'plugin', 'mine@market', { enabled: false })]) },
      codex: { snapshot: snapshot('codex', [extension('codex', 'mcp', 'github', { scope: 'project', operations: { install: true, uninstall: false, enable: false, disable: false, update: false } })]) },
    }, catalog, { providers: ['claude', 'codex'], pluginProviders: ['claude'] })
    const github = table.items.find(({ name }) => name === 'GitHub')!
    expect(github.installs.map(({ toolName, canRemove, note }) => [toolName, canRemove, note])).toEqual([['Claude Code', true, undefined], ['Codex', false, '仅在当前项目中使用']])
    expect(github).toMatchObject({ addsTo: [], catalogId: 'github', category: 'development', caution: '请留意' })
    expect(table.items.find(({ name }) => name === '本地文件')).toMatchObject({ needsFolder: true, addsTo: ['Claude Code', 'Codex'], installs: [] })
    expect(table.items.find(({ name }) => name === '代码审查')).toMatchObject({ addsTo: ['Claude Code'], abilities: ['在命令列表里能看到'] })
    expect(table.items.find(({ name }) => name === 'mine@market')).toMatchObject({ catalogId: null, addsTo: [], installs: [{ enabled: false }] })
  })

  it('never lists a market plugin nobody installed, and hides addresses and paths', () => {
    const table = buildSkillsTable({
      claude: { snapshot: snapshot('claude', [
        extension('claude', 'plugin', 'random@claude-plugins-official', { installed: false }),
        extension('claude', 'mcp', 'shop', { description: 'https://mcp.example.test/?key=secret' }),
      ]) },
      codex: { snapshot: snapshot('codex', [extension('codex', 'skill', skillPath, { name: 'report', description: '写周报' })]), nativeSkills: [nativeSkill] },
    }, catalog, allTools)
    const text = JSON.stringify(table.items)
    expect(text).not.toContain('random@')
    expect(text).not.toContain('secret')
    expect(text).not.toContain('SKILL.md')
    expect(table.items.find(({ name }) => name === 'shop')).toMatchObject({ kind: 'plugin', summary: '您自己添加的外部服务（MCP）' })
    expect(table.items.find(({ name }) => name === 'report')?.installs).toMatchObject([{ toolName: 'Codex', canToggle: true, canRemove: true }])
  })

  it('keeps tool-made skills read-only and apart from the customer\'s own', () => {
    const system: SkillDto = { ...nativeSkill, id: `${skillPath}2`, path: `${skillPath}2`, managed: false, scope: 'system' }
    const table = buildSkillsTable({
      codex: { snapshot: snapshot('codex', [extension('codex', 'skill', `${skillPath}2`, { name: 'report' }), extension('codex', 'skill', skillPath, { name: 'report' }), extension('codex', 'skill', '/gone/SKILL.md', { name: 'gone' })]), nativeSkills: [system, nativeSkill] },
    }, [], allTools)
    const reports = table.items.filter(({ name }) => name === 'report')
    expect(reports.map(({ installs }) => [installs[0].canRemove, installs[0].note])).toEqual([[false, '随 Codex 更新'], [true, undefined]])
    expect(table.items.find(({ name }) => name === 'gone')?.installs).toMatchObject([{ canToggle: false, canRemove: false }])
  })

  it('says what could not be read instead of pretending nothing is installed', () => {
    const table = buildSkillsTable({ claude: 'failed', codex: { snapshot: snapshot('codex', [], ['plugin', 'mcp']) } }, catalog, { providers: ['claude', 'codex'], pluginProviders: ['claude'] })
    expect(table.problems).toEqual(['Claude Code 里装了什么暂时读不到', 'Codex 的外部服务（MCP）没有读全'])
    expect(table.items.find(({ name }) => name === 'GitHub')?.addsTo).toEqual(['Codex'])
  })

  it('says which tools worked and which did not', () => {
    const words = { done: '已添加', failed: '没有成功' }
    expect(summarizeToolResults(['claude'], [], words)).toEqual({ ok: true, message: '已添加' })
    expect(summarizeToolResults([], ['codex'], words)).toEqual({ ok: false, message: '没有成功' })
    expect(summarizeToolResults(['claude'], ['codex', 'grok'], words)).toEqual({ ok: false, message: 'Claude Code 已完成，Codex、Grok 没有成功，请稍后再试' })
  })
})

describe('skills for a conversation', () => {
  const mine = (name: string, overrides: Partial<SkillDto> = {}): SkillDto => ({ ...nativeSkill, id: `/skills/${name}`, path: `/skills/${name}/SKILL.md`, name, ...overrides })

  it('lists what the customer installed and turned on, once each, as plain words without a place', () => {
    const listed = listSkillsForChat([
      mine('周报整理', { description: '  第一行\n第二行\u202e\u0007 ' }),
      mine('周报整理', { path: '/other/SKILL.md', description: '另一份' }),
      mine('off', { enabled: false }),
      mine('built-in', { scope: 'system', managed: false }),
      mine('of-a-project', { scope: 'repo' }),
      mine('a\nb'),
      mine('../up'),
      mine('long', { description: '🙂'.repeat(500) }),
      mine('silent', { description: '' }),
    ])
    expect(listed.map(({ id, name, summary }) => [id, name, summary])).toEqual([
      ['周报整理', '周报整理', '第一行 第二行'], ['long', 'long', '🙂'.repeat(200)], ['silent', 'silent', ''],
    ])
    expect(JSON.stringify(listed)).not.toContain('SKILL.md')
  })

  it('reads the list anew every time, only for Codex, and says when it cannot', async () => {
    const fixture = createFixture()
    expect(await fixture.call('listForChat', { providerId: 'codex' })).toEqual({ ok: true, data: { skills: [{ id: 'report', name: 'report', summary: '写周报' }] } })
    fixture.codex.listSkills.mockResolvedValueOnce([])
    expect(await fixture.call('listForChat', { providerId: 'codex' })).toEqual({ ok: true, data: { skills: [] } })
    fixture.codex.listSkills.mockRejectedValueOnce(new Error('EACCES C:\\private'))
    expect(await fixture.call('listForChat', { providerId: 'codex' })).toEqual({ ok: false, error: { code: 'FAILED', customerMessage: '技能没有读到，请稍后重试', retryable: true } })
    fixture.codex.listSkills.mockClear()
    expect(await fixture.call('listForChat', { providerId: 'claude' })).toMatchObject({ ok: false, error: { code: 'NO_TOOL' } })
    expect(await fixture.call('listForChat', {})).toMatchObject({ ok: false })
    expect(fixture.codex.listSkills).not.toHaveBeenCalled()
  })
})

describe('skills safety helpers', () => {
  it('only forwards recognized recovery guidance when a project or skill is unavailable', () => {
    const guidance = [
      '原工作文件夹已不存在，请重新选择文件夹。',
      '技能没有移除，原文件已恢复。请关闭占用文件的程序后重试。',
      '技能没有完全恢复，完整副本已保留在星芒回收站。请先核对文件，暂时不要重试。',
      '技能备份没有完成，原文件未删除。请检查磁盘空间和文件权限后重试。',
      '技能里有链接到别处的文件，为了安全没有移除。',
    ]
    for (const message of guidance) {
      expect(describeSkillFailure(new Error(message), '未完成')).toBe(message)
      expect(describeSkillFailure(new Error(message + 'private detail'), '未完成')).not.toContain('private detail')
    }
  })

  it('refuses a whole disk or the home folder', () => {
    const home = 'C:\\Users\\demo'
    for (const folder of ['C:\\', 'C:\\Users', 'C:\\Users\\demo', 'relative']) expect(isTooBroadFolder(folder, home, path.win32), folder).toBe(true)
    for (const folder of ['C:\\Users\\demo\\资料', 'D:\\工作']) expect(isTooBroadFolder(folder, home, path.win32), folder).toBe(false)
    expect(isTooBroadFolder('/', '/home/demo', path.posix)).toBe(true)
    expect(isTooBroadFolder('/home/demo/a', '/home/demo', path.posix)).toBe(false)
    for (const folder of ['/Volumes', '/Volumes/资料盘', '/Users']) expect(isTooBroadFolder(folder, '/Users/demo', path.posix), folder).toBe(true)
    expect(isTooBroadFolder('/Volumes/资料盘/订单', '/Users/demo', path.posix)).toBe(false)
  })

  it('never repeats raw errors to the customer', () => {
    expect(describeSkillFailure(new Error('spawn EPERM C:\\Users\\demo'), '没有做成')).toBe('没有做成')
    expect(describeSkillFailure(new Error('Skill 已存在：report'), '没有做成')).toBe('已经有同名的了，没有覆盖它')
    expect(describeSkillFailure('x', '没有做成')).toBe('没有做成')
    expect(describeSkillFailure(new Error('该压缩包是空文件，没有内容。'), '没有做成')).toBe('压缩包是空文件，没有内容')
  })
})

describe('skills domain', () => {
  it('keeps manual recovery instructions even when removing a copy on another tool succeeds', async () => {
    const fixture = createFixture({ lists: { claude: async () => snapshot('claude', [extension('claude', 'skill', 'report')]) } })
    const warning = '技能没有完全恢复，完整副本已保留在星芒回收站。请先核对文件，暂时不要重试。'
    fixture.codex.uninstallSkill.mockRejectedValue(new Error(warning))
    await fixture.open()
    const report = fixture.item('report')
    await fixture.call('removeItem', { itemId: report.id, installIds: report.installs.map(({ id }) => id) })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.finished()[0]).toMatchObject({ ok: false, message: `Claude Code 已完成。Codex 的${warning}` })
  })

  it('distinguishes a failed read from a missing compatible tool without hiding the original caution', async () => {
    const fixture = createFixture({ lists: { claude: async () => { throw new Error('private detail') } } })
    await fixture.open()
    const item = fixture.item('代码审查')
    expect(item.addsTo).toEqual([])
    expect(item.caution).toContain('请留意')
    expect(item.caution).toContain('Claude Code')
    expect(item.caution).not.toContain('private detail')
    expect(await fixture.call('addItem', { itemId: item.id })).toMatchObject({
      ok: false, error: { code: 'FAILED', customerMessage: expect.stringContaining('重新读取') },
    })
    expect(fixture.mutate).not.toHaveBeenCalled()
  })

  it.each(['addItem', 'connectServer', 'importSkill', 'setEnabled', 'removeItem'] as const)(
    'checks the installation at write time for %s even with a fresh page',
    async (method) => {
      const readTools = vi.fn<SkillsDependencies['readTools']>().mockResolvedValue({ providers: ['codex'], pluginProviders: [] })
      const fixture = createFixture({ dependencies: { readTools }, now: () => 1_000 })
      await fixture.open()
      const report = fixture.item('report')
      const target = { itemId: report.id, installIds: [report.installs[0].id] }
      readTools.mockResolvedValue({ providers: [], pluginProviders: [] })
      const input = {
        addItem: { itemId: fixture.item('GitHub').id },
        connectServer: { name: 'shop', url: 'https://mcp.example.test/' },
        importSkill: { from: 'folder' },
        setEnabled: { ...target, enabled: false },
        removeItem: target,
      }
      const result = await fixture.call(method, input[method])
      if (method !== 'connectServer') await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
      expect(fixture.codex.addMcpServer).not.toHaveBeenCalled()
      expect(fixture.codex.importSkill).not.toHaveBeenCalled()
      expect(fixture.codex.setSkillEnabled).not.toHaveBeenCalled()
      expect(fixture.codex.uninstallSkill).not.toHaveBeenCalled()
      expect(fixture.mutate).not.toHaveBeenCalled()
      expect(method === 'connectServer' ? result : fixture.finished()[0]).toMatchObject({ ok: false })
      expect(readTools).toHaveBeenCalledWith(true)
      await vi.waitFor(() => expect(fixture.latest().hasTools).toBe(false))
    },
  )

  it('checks again after extracting an archive and does not silently add a newly detected tool', async () => {
    const readTools = vi.fn<SkillsDependencies['readTools']>().mockResolvedValue({ providers: ['codex'], pluginProviders: [] })
    const fixture = createFixture({ dependencies: { readTools, extractArchive: async () => {
      readTools.mockResolvedValue({ providers: ['claude'], pluginProviders: ['claude'] })
      return 'unpacked'
    } } })
    await fixture.open()
    await fixture.call('importSkill', { from: 'archive' })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.codex.importSkill).not.toHaveBeenCalled()
    expect(fixture.mutate).not.toHaveBeenCalled()
    expect(fixture.discardArchives).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(fixture.item('代码审查').addsTo).toEqual(['Claude Code']))
  })

  it('does not write on a failed installation check or repeat the underlying error', async () => {
    const readTools = vi.fn<SkillsDependencies['readTools']>().mockResolvedValue(allTools)
    const fixture = createFixture({ dependencies: { readTools } })
    await fixture.open()
    readTools.mockRejectedValue(new Error('private detail'))
    await fixture.call('addItem', { itemId: fixture.item('代码审查').id })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.mutate).not.toHaveBeenCalled()
    expect(fixture.finished()[0]).toMatchObject({ ok: false, message: expect.stringContaining('重新读取') })
    expect(fixture.finished()[0].message).not.toContain('private detail')
  })

  it('names the tool that stays enabled after switching off the other copy', async () => {
    const fixture = createFixture({ lists: { codex: async () => snapshot('codex', [extension('codex', 'mcp', 'github')]) } })
    await fixture.open()
    const item = fixture.item('GitHub')
    await fixture.call('setEnabled', { itemId: item.id, installIds: item.installs.filter((copy) => copy.canToggle).map((copy) => copy.id), enabled: false })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.mutate).toHaveBeenCalledExactlyOnceWith({ provider: 'codex', kind: 'mcp', action: 'disable', id: 'github', scope: 'user' })
    expect(fixture.finished()[0].message).toContain('Codex')
    expect(fixture.finished()[0].message).toContain('Claude Code 仍在启用')
  })

  it('explains the limits of a new plugin in home conversations', async () => {
    const fixture = createFixture()
    await fixture.open()
    await fixture.call('addItem', { itemId: fixture.item('代码审查').id })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.finished()[0].message).toContain('首页对话')
  })

  it('does not wait for a full system scan on a cold skills list or a manual reload', async () => {
    const scanSystem = vi.fn(async () => { throw new Error('不应查更新') })
    const cachedScan = vi.fn(async () => null)
    const inspectExtensionTools = vi.fn(async () => ({ commandLine: ['claude'], codexDesktop: true }))
    const list = vi.fn(async (provider: ActiveProviderId) => snapshot(provider, []))
    const fixture = createDomainFixture({
      definition: skillsDomain,
      parts: {
        systemService: { scanSystem, cachedScan, inspectExtensionTools } as never,
        hostOptions: {
          extensionService: { listSkills: async () => [] },
          providerExtensionService: { list, getRepositoryRoot: () => null },
        } as never,
      },
      create: (environment) => createSkillsRuntime(environment),
    })
    for (const method of ['getOverview', 'refresh']) {
      const before = fixture.events().length
      await fixture.call(method)
      await vi.waitFor(() => expect(fixture.events().slice(before).at(-1)).toMatchObject({ type: 'changed', overview: { ready: true, hasTools: true } }))
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(method === 'getOverview' ? 2 : 4))
    }
    expect(scanSystem).not.toHaveBeenCalled()
    expect(inspectExtensionTools).toHaveBeenCalledTimes(2)
    expect(list.mock.calls.map(([id]) => id)).toEqual(['claude', 'codex', 'claude', 'codex'])
  })

  it('answers at once and sends the list when it has been read, signed in or not', async () => {
    const pending = deferred<ProviderExtensionsSnapshot>()
    const fixture = createFixture({ lists: { grok: () => pending.promise } })
    expect(await fixture.call('getOverview')).toEqual({ ok: true, data: { ready: false, items: [], problems: [], hasTools: false } })
    pending.resolve(snapshot('grok', []))
    await vi.waitFor(() => expect(fixture.latest()).toMatchObject({ ready: true, hasTools: true, problems: [] }))
    fixture.finishSwitch(null)
    expect(await fixture.call('getOverview')).toMatchObject({ ok: true, data: { ready: true } })
  })

  it('keeps only saved user connections visible without making an absent Codex writable', async () => {
    const readTools = vi.fn<SkillsDependencies['readTools']>().mockResolvedValue({ providers: [], pluginProviders: [] })
    const fixture = createFixture({ dependencies: { readTools } })
    fixture.codex.listMcpServers.mockResolvedValue([
      { name: 'shop', enabled: false, origin: 'user', url: 'https://example.test/?key=secret' },
      { name: 'other', enabled: true, origin: 'plugin', url: null },
    ])
    await fixture.open()
    expect(fixture.latest()).toMatchObject({ ready: true, hasTools: false, problems: [] })
    expect(fixture.latest().items.filter((item) => item.catalogId === null)).toMatchObject([{
      name: 'shop', summary: '您自己添加的外部服务（MCP）', addsTo: [],
      installs: [{ toolName: 'Codex', enabled: false, canToggle: false, canRemove: false, note: '未安装' }],
    }])
    expect(JSON.stringify(fixture.latest())).not.toContain('secret')
    expect(fixture.list).not.toHaveBeenCalled()
    expect(fixture.codex.listSkills).not.toHaveBeenCalled()
    const item = fixture.item('shop')
    const target = { itemId: item.id, installIds: [item.installs[0].id] }
    expect(await fixture.call('setEnabled', { ...target, enabled: true })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(await fixture.call('removeItem', target)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(await fixture.call('addItem', { itemId: fixture.item('GitHub').id })).toMatchObject({ ok: false, error: { code: 'NO_TOOL' } })
    expect(await fixture.call('connectServer', { name: 'new', url: 'https://example.test/' })).toMatchObject({ ok: false, error: { code: 'NO_TOOL' } })
    expect(await fixture.call('importSkill', { from: 'folder' })).toMatchObject({ ok: false, error: { code: 'NO_TOOL' } })
    expect(fixture.mutate).not.toHaveBeenCalled()
    expect(fixture.codex.removeMcpServer).not.toHaveBeenCalled()
    expect(fixture.codex.addMcpServer).not.toHaveBeenCalled()

    // 只装回桌面端后，恢复原有操作，不再多列一份。旧的只读编号不能用来移除。
    readTools.mockResolvedValue({ providers: ['codex'], pluginProviders: [] })
    fixture.lists.codex = async () => snapshot('codex', [extension('codex', 'mcp', 'shop')])
    await fixture.call('refresh')
    await vi.waitFor(() => expect(fixture.latest().hasTools).toBe(true))
    expect(fixture.item('shop').installs).toMatchObject([{ canToggle: true, canRemove: true }])
    expect(await fixture.call('removeItem', target)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(fixture.codex.listMcpServers).toHaveBeenCalledOnce()
  })

  it('names the external services that could not be read even when Codex is absent', async () => {
    const fixture = createFixture({ dependencies: { readTools: async () => ({ providers: [], pluginProviders: [] }) } })
    fixture.codex.listMcpServers.mockRejectedValueOnce(new Error('EPERM'))
    await fixture.open()
    expect(fixture.latest().problems).toEqual(['Codex 的外部服务（MCP）没有读全'])
  })

  it('has no warning or extra items when neither Codex nor its configuration exists', async () => {
    const fixture = createFixture({ dependencies: { readTools: async () => ({ providers: [], pluginProviders: [] }) } })
    await fixture.open()
    expect(fixture.latest()).toMatchObject({ ready: true, hasTools: false, problems: [] })
    expect(fixture.latest().items.every(({ installs, addsTo }) => !installs.length && !addsTo.length)).toBe(true)
    expect(fixture.list).not.toHaveBeenCalled()
    expect(fixture.runtimeLog.exception).not.toHaveBeenCalled()
  })

  it('keeps the matching connection on another tool writable while the saved Codex copy is read only', async () => {
    const fixture = createFixture({
      dependencies: { readTools: async () => ({ providers: ['claude'], pluginProviders: ['claude'] }) },
      lists: { claude: async () => snapshot('claude', [extension('claude', 'mcp', 'shop')]) },
    })
    fixture.codex.listMcpServers.mockResolvedValue([{ name: 'shop', enabled: true, origin: 'user', url: null }])
    await fixture.open()
    const item = fixture.item('shop')
    expect(fixture.latest().items.filter(({ name }) => name === 'shop')).toHaveLength(1)
    expect(item.installs).toMatchObject([
      { toolName: 'Claude Code', canToggle: true, canRemove: true },
      { toolName: 'Codex', canToggle: false, canRemove: false },
    ])
    expect(fixture.item('GitHub').addsTo).toEqual(['Claude Code'])
    expect(await fixture.call('removeItem', { itemId: item.id, installIds: item.installs.map(({ id }) => id) })).toMatchObject({ ok: false })
    expect(fixture.mutate).not.toHaveBeenCalled()
    await fixture.call('removeItem', { itemId: item.id, installIds: [item.installs[0].id] })
    await vi.waitFor(() => expect(fixture.mutate).toHaveBeenCalledExactlyOnceWith({ provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'shop', scope: 'user' }))
    expect(fixture.codex.removeMcpServer).not.toHaveBeenCalled()
  })

  it('only reads local lists when opening, retrying and rereading after a change', async () => {
    const fixture = createFixture()
    await fixture.open()
    const localReads = allTools.providers.map((provider) => [provider, { checkUpdates: false }])
    expect(fixture.list.mock.calls).toEqual(localReads)
    await fixture.call('refresh')
    await vi.waitFor(() => expect(fixture.list.mock.calls).toEqual([...localReads, ...localReads]))
    await fixture.call('addItem', { itemId: fixture.item('代码审查').id })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.classicMutation).not.toHaveBeenCalled()
    expect(fixture.mutate).toHaveBeenCalledOnce()
    expect(fixture.list.mock.calls).toEqual([...localReads, ...localReads, ['claude', { checkUpdates: false }]])
  })

  it('shows progress until the shared reread finishes even if another action completes first', async () => {
    const readTools = vi.fn<SkillsDependencies['readTools']>().mockResolvedValue(allTools)
    const fixture = createFixture({ dependencies: { readTools } })
    await fixture.open()
    const pending = deferred<ProviderExtensionsSnapshot>()
    fixture.lists.grok = () => pending.promise
    await fixture.call('refresh')
    await fixture.call('refresh')
    expect(fixture.latest()).toMatchObject({ ready: true, refreshing: true, hasTools: true })
    expect(await fixture.call('getOverview')).toMatchObject({ ok: true, data: { refreshing: true } })
    await fixture.call('addItem', { itemId: fixture.item('代码审查').id })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.latest().refreshing).toBe(true)
    pending.reject(new Error('private path'))
    await vi.waitFor(() => expect(fixture.latest().refreshing).toBeFalsy())
    expect(fixture.latest().problems).toEqual(['Grok 里装了什么暂时读不到'])
    // 一次手动刷新，写入前还要单独核实安装状态，不重复读取扩展列表。
    expect(readTools.mock.calls).toEqual([[false], [true], [true]])
    fixture.lists.grok = async () => snapshot('grok', [])
    await fixture.call('refresh')
    await vi.waitFor(() => expect(fixture.latest().problems).toEqual([]))
    expect(fixture.latest().refreshing).toBeFalsy()
  })

  it('keeps a scan failure visible until its retry actually finishes', async () => {
    const pending = deferred<typeof allTools>()
    const readTools = vi.fn<SkillsDependencies['readTools']>()
      .mockRejectedValueOnce(new Error('private path'))
      .mockReturnValueOnce(pending.promise)
    const fixture = createFixture({ dependencies: { readTools } })
    await fixture.open()
    const problems = ['暂时没查出这台电脑上装了哪些工具']
    expect(fixture.latest().problems).toEqual(problems)
    await fixture.call('refresh')
    expect(await fixture.call('getOverview')).toMatchObject({ ok: true, data: { refreshing: true, problems } })
    pending.resolve(allTools)
    await vi.waitFor(() => expect(fixture.latest().problems).toEqual([]))
    expect(fixture.latest().refreshing).toBeFalsy()
  })

  it('follows a project switch during the first read without publishing the old list', async () => {
    let root = path.resolve('/work/shop')
    const slow = deferred<ProviderExtensionsSnapshot>()
    const fixture = createFixture({
      repositoryRoot: () => root,
      dependencies: { readTools: async () => ({ providers: ['claude'], pluginProviders: ['claude'] }) },
      lists: { claude: () => slow.promise },
    })
    await fixture.call('getOverview')
    await vi.waitFor(() => expect(fixture.list).toHaveBeenCalledOnce())
    root = path.resolve('/work/blog')
    fixture.lists.claude = async () => snapshot('claude', [extension('claude', 'skill', 'blog')])
    await fixture.call('getOverview')
    slow.resolve(snapshot('claude', [extension('claude', 'skill', 'shop')]))
    await vi.waitFor(() => expect(fixture.item('blog')).toBeDefined())
    expect(fixture.events()).toHaveLength(1)
    expect(fixture.item('shop')).toBeUndefined()
    expect(fixture.list).toHaveBeenCalledTimes(2)
  })

  it('reads again in the background when the page is opened much later', async () => {
    let clock = 1_000
    const fixture = createFixture({ now: () => clock })
    await fixture.open()
    await fixture.call('getOverview')
    expect(fixture.list).toHaveBeenCalledTimes(3)
    clock += 60_000
    expect(await fixture.call('getOverview')).toMatchObject({ ok: true, data: { ready: true } })
    await vi.waitFor(() => expect(fixture.list).toHaveBeenCalledTimes(6))
  })

  it('adds a checked plugin with the command from the catalog, not from the page', async () => {
    const installing = deferred<void>()
    const fixture = createFixture({ mutate: () => installing.promise })
    await fixture.open()
    const { id } = fixture.item('代码审查')
    expect(await fixture.call('addItem', { itemId: id })).toEqual({ ok: true, data: { started: true } })
    expect(await fixture.call('addItem', { itemId: id })).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(fixture.item('代码审查').busy).toBe(true)
    expect(fixture.host.activeWork()).toEqual([{ label: '技能插件', count: 1, mayCost: false, keepsRunning: 1 }])
    installing.resolve()
    await vi.waitFor(() => expect(fixture.finished()).toEqual([{ type: 'finished', ok: true, message: '已添加“代码审查”。请单独打开工具使用，首页对话不加载此插件' }]))
    expect(fixture.mutate).toHaveBeenCalledExactlyOnceWith({ provider: 'claude', kind: 'plugin', action: 'install', source: 'code-review@claude-plugins-official' })
    expect(fixture.item('代码审查').busy).toBe(false)
    expect(fixture.host.activeWork()).toEqual([])
  })

  it('asks for a folder first and adds nothing when the customer cancels or picks too much', async () => {
    // 选的文件夹要真的有，这里只借用一个现成的。
    const folder = fs.realpathSync(os.tmpdir())
    const chooseFolder = vi.fn<SkillsDependencies['chooseFolder']>().mockResolvedValueOnce(null).mockResolvedValueOnce(path.resolve('/')).mockResolvedValue(folder)
    const fixture = createFixture({ dependencies: { chooseFolder } })
    await fixture.open()
    const { id } = fixture.item('本地文件')
    expect(await fixture.call('addItem', { itemId: id })).toEqual({ ok: true, data: { started: false } })
    expect(await fixture.call('addItem', { itemId: id })).toMatchObject({ ok: false, error: { code: 'FAILED' } })
    expect(fixture.codex.addMcpServer).not.toHaveBeenCalled()
    expect(await fixture.call('addItem', { itemId: id })).toEqual({ ok: true, data: { started: true } })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.codex.addMcpServer).toHaveBeenCalledExactlyOnceWith({ name: 'files', type: 'stdio', command: 'npx', args: ['-y', 'server', folder], env: {} })
    expect(fixture.mutate.mock.calls.map(([input]) => [input.provider, input.kind, input.id, input.scope])).toEqual([['claude', 'mcp', 'files', 'user'], ['grok', 'mcp', 'files', 'user']])
  })

  it('goes on with the other tools when one fails, and says so without the raw error', async () => {
    const fixture = createFixture({ mutate: async () => { throw new Error('ENOENT C:\\Users\\demo') } })
    await fixture.open()
    await fixture.call('addItem', { itemId: fixture.item('GitHub').id })
    await vi.waitFor(() => expect(fixture.finished()).toEqual([{ type: 'finished', ok: false, message: 'Codex 已完成，Grok 没有成功，请稍后再试' }]))
    expect(fixture.runtimeLog.exception).toHaveBeenCalledWith('main', 'skills.add-failed', expect.any(Error), { provider: 'grok' })
  })

  it('adds the rest later without touching the tools that already have it', async () => {
    const installed = new Set<string>(['claude'])
    const own = (provider: ActiveProviderId) => async () => snapshot(provider, installed.has(provider) ? [extension(provider, 'mcp', 'github')] : [])
    let broken = true
    const fixture = createFixture({
      lists: { claude: own('claude'), codex: own('codex'), grok: own('grok') },
      mutate: async ({ provider }) => {
        if (broken) throw new Error('ENOENT')
        installed.add(provider)
      },
    })
    fixture.codex.addMcpServer.mockImplementation(async () => { installed.add('codex'); return [] })
    await fixture.open()
    expect(fixture.item('GitHub').addsTo).toEqual(['Codex', 'Grok'])
    await fixture.call('addItem', { itemId: fixture.item('GitHub').id })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.item('GitHub')).toMatchObject({ addsTo: ['Grok'], installs: [{ toolName: 'Claude Code' }, { toolName: 'Codex' }] })

    broken = false
    expect(await fixture.call('addItem', { itemId: fixture.item('GitHub').id })).toEqual({ ok: true, data: { started: true } })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(2))
    expect(fixture.finished()[1]).toMatchObject({ ok: true })
    expect(fixture.codex.addMcpServer).toHaveBeenCalledOnce()
    expect(fixture.mutate.mock.calls.map(([{ provider }]) => provider)).toEqual(['grok', 'grok'])
    expect(fixture.item('GitHub').addsTo).toEqual([])
    expect(await fixture.call('addItem', { itemId: fixture.item('GitHub').id })).toMatchObject({ ok: false, error: { code: 'NO_TOOL' } })
  })

  it('toggles and removes only copies that belong to the item and allow it', async () => {
    const fixture = createFixture()
    await fixture.open()
    const report = fixture.item('report')
    const github = fixture.item('GitHub')
    expect(await fixture.call('setEnabled', { itemId: github.id, installIds: [github.installs[0].id], enabled: false })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(await fixture.call('removeItem', { itemId: report.id, installIds: [github.installs[0].id] })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(await fixture.call('removeItem', { itemId: `skill:${'0'.repeat(24)}`, installIds: [report.installs[0].id] })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    await fixture.call('setEnabled', { itemId: report.id, installIds: [report.installs[0].id], enabled: false })
    await vi.waitFor(() => expect(fixture.codex.setSkillEnabled).toHaveBeenCalledExactlyOnceWith(skillPath, false))
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    await fixture.call('removeItem', { itemId: report.id, installIds: [report.installs[0].id] })
    await vi.waitFor(() => expect(fixture.codex.uninstallSkill).toHaveBeenCalledExactlyOnceWith(skillPath))
    await fixture.call('removeItem', { itemId: github.id, installIds: [github.installs[0].id] })
    await vi.waitFor(() => expect(fixture.mutate).toHaveBeenCalledExactlyOnceWith({ provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'github', scope: 'user' }))
  })

  it('removes the project copy as a project copy', async () => {
    const project = path.resolve('/work/shop')
    const fixture = createFixture({ repositoryRoot: () => project, lists: { claude: async () => snapshot('claude', [extension('claude', 'plugin', 'mine@market', { scope: 'local' })]) } })
    await fixture.open()
    const mine = fixture.item('mine@market')
    await fixture.call('removeItem', { itemId: mine.id, installIds: [mine.installs[0].id] })
    await vi.waitFor(() => expect(fixture.mutate).toHaveBeenCalledExactlyOnceWith({ provider: 'claude', kind: 'plugin', action: 'uninstall', id: 'mine@market', scope: 'local', expectedRepositoryRoot: project }))
  })

  it('shares one import across both pickers, the queue, extraction and the final reread', async () => {
    const adding = deferred<void>()
    const picking = deferred<string>()
    const extracting = deferred<string>()
    const rereading = deferred<ProviderExtensionsSnapshot>()
    const chooseArchive = vi.fn(() => picking.promise)
    const chooseFolder = vi.fn(async () => null)
    const extractArchive = vi.fn(() => extracting.promise)
    const fixture = createFixture({
      dependencies: { chooseArchive, chooseFolder, extractArchive },
      mutate: async ({ kind }) => { if (kind === 'plugin') await adding.promise },
    })
    await fixture.open()
    await fixture.call('addItem', { itemId: fixture.item('代码审查').id })
    const first = fixture.call('importSkill', { from: 'archive' })
    await vi.waitFor(() => expect(chooseArchive).toHaveBeenCalledOnce())
    expect(await fixture.call('getOverview')).toMatchObject({ data: { importing: true } })
    const busy = { ok: false, error: { code: 'BUSY' } }
    expect(await fixture.call('importSkill', { from: 'folder' })).toMatchObject(busy)
    picking.resolve('skill.zip')
    expect(await first).toEqual({ ok: true, data: { started: true } })
    expect(await fixture.call('importSkill', { from: 'archive' })).toMatchObject(busy)
    expect(fixture.host.activeWork()).toEqual([{ label: '技能插件', count: 2, mayCost: false, keepsRunning: 2 }])
    expect(extractArchive).not.toHaveBeenCalled()

    adding.resolve()
    await vi.waitFor(() => expect(extractArchive).toHaveBeenCalledOnce())
    expect(fixture.finished()).toHaveLength(1)
    expect(fixture.latest().importing).toBe(true)
    expect(await fixture.call('importSkill', { from: 'folder' })).toMatchObject(busy)
    fixture.lists.codex = () => rereading.promise
    extracting.resolve('skill')
    await vi.waitFor(() => expect(fixture.discardArchives).toHaveBeenCalledOnce())
    expect(await fixture.call('importSkill', { from: 'folder' })).toMatchObject(busy)
    expect(chooseFolder).not.toHaveBeenCalled()
    expect(chooseArchive).toHaveBeenCalledOnce()
    rereading.resolve(snapshot('codex', []))
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(2))
    expect(fixture.latest().importing).toBeFalsy()
    expect(fixture.codex.importSkill).toHaveBeenCalledOnce()
    expect(fixture.mutate.mock.calls.filter(([input]) => input.kind === 'skill')).toHaveLength(2)
    expect(fixture.host.activeWork()).toEqual([])
    expect(await fixture.call('importSkill', { from: 'folder' })).toEqual({ ok: true, data: { started: false } })
  })

  it('can import again after a cancellation, picker error or failed import', async () => {
    const chooseFolder = vi.fn<SkillsDependencies['chooseFolder']>().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('EPERM')).mockResolvedValue('skill')
    const importing = deferred<void>()
    const fixture = createFixture({
      dependencies: { chooseFolder, extractArchive: async () => { throw new Error('损坏、设有密码') } },
      mutate: () => importing.promise,
    })
    await fixture.open()
    expect(await fixture.call('importSkill', { from: 'folder' })).toEqual({ ok: true, data: { started: false } })
    expect(fixture.latest().importing).toBeFalsy()
    expect(await fixture.call('importSkill', { from: 'folder' })).toMatchObject({ ok: false })
    expect(fixture.latest().importing).toBeFalsy()
    expect(fixture.finished()).toEqual([])
    expect(await fixture.call('importSkill', { from: 'archive' })).toEqual({ ok: true, data: { started: true } })
    await vi.waitFor(() => expect(fixture.finished()).toMatchObject([{ ok: false }]))
    expect(fixture.latest().importing).toBeFalsy()
    expect(await fixture.call('importSkill', { from: 'folder' })).toEqual({ ok: true, data: { started: true } })
    expect(await fixture.call('importSkill', { from: 'archive' })).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    importing.resolve()
    await vi.waitFor(() => expect(fixture.finished()).toMatchObject([{ ok: false }, { ok: true }]))
    expect(chooseFolder).toHaveBeenCalledTimes(3)
    expect(fixture.codex.importSkill).toHaveBeenCalledOnce()
  })

  it('does not start an import if the runtime closes with a picker open', async () => {
    const picking = deferred<string>()
    const chooseFolder = vi.fn(() => picking.promise)
    const fixture = createFixture({ dependencies: { chooseFolder } })
    await fixture.open()
    const first = fixture.call('importSkill', { from: 'folder' })
    await vi.waitFor(() => expect(chooseFolder).toHaveBeenCalledOnce())
    fixture.host.dispose()
    picking.resolve('skill')
    await first
    expect(fixture.mutate).not.toHaveBeenCalled()
    expect(fixture.codex.importSkill).not.toHaveBeenCalled()
  })

  it('imports a zip into every tool and always throws away the unpacked copy', async () => {
    const fixture = createFixture()
    await fixture.open()
    expect(await fixture.call('importSkill', { from: 'archive' })).toEqual({ ok: true, data: { started: true } })
    await vi.waitFor(() => expect(fixture.finished()).toEqual([{ type: 'finished', ok: true, message: '技能已导入 Claude Code、Codex、Grok' }]))
    expect(fixture.codex.importSkill).toHaveBeenCalledExactlyOnceWith({ sourcePath: path.resolve('/data/skill-archives/x/skill'), scope: 'user' })
    expect(fixture.discardArchives).toHaveBeenCalledOnce()

    const broken = createFixture({ dependencies: { extractArchive: async () => { throw new Error('无法打开该压缩包：文件可能已损坏、设有密码，或不是 zip 格式。') } } })
    await broken.open()
    await broken.call('importSkill', { from: 'archive' })
    await vi.waitFor(() => expect(broken.finished()).toEqual([{ type: 'finished', ok: false, message: '压缩包打不开，可能已损坏或设有密码' }]))
    expect(broken.discardArchives).toHaveBeenCalledOnce()
    expect(broken.codex.importSkill).not.toHaveBeenCalled()
  })

  it('connects a server in every tool and keeps catalog names for the catalog', async () => {
    const fixture = createFixture()
    await fixture.open()
    expect(await fixture.call('connectServer', { name: 'files', url: 'https://mcp.example.test/' })).toMatchObject({ ok: false, error: { code: 'FAILED' } })
    expect(await fixture.call('connectServer', { name: 'shop', url: 'https://mcp.example.test/' })).toEqual({ ok: true, data: { connected: true } })
    expect(fixture.codex.addMcpServer).toHaveBeenCalledExactlyOnceWith({ name: 'shop', type: 'http', url: 'https://mcp.example.test/' })
    expect(fixture.mutate).toHaveBeenCalledTimes(2)
    const taken = createFixture({ mutate: async () => { throw new Error('MCP server shop already exists in user config') } })
    await taken.open()
    taken.codex.addMcpServer.mockRejectedValue(new Error('已有同名连接，未覆盖。请重新加载后核对。'))
    expect(await taken.call('connectServer', { name: 'shop', url: 'https://mcp.example.test/' })).toMatchObject({ ok: false, error: { customerMessage: '已经有同名的了，没有覆盖它' } })
  })

  it('finishes a half made connection when tried again, without being stopped by its own first half', async () => {
    const connected = new Set<string>()
    const own = (provider: ActiveProviderId) => async () => snapshot(provider, connected.has(provider) ? [extension(provider, 'mcp', 'shop')] : [])
    let broken = true
    const add = (provider: ActiveProviderId) => {
      if (connected.has(provider)) throw new Error('MCP server shop already exists in user config')
      if (provider === 'grok' && broken) throw new Error('ENOENT')
      connected.add(provider)
    }
    const fixture = createFixture({
      lists: { claude: own('claude'), codex: own('codex'), grok: own('grok') },
      mutate: async ({ provider }) => { add(provider as ActiveProviderId) },
    })
    fixture.codex.addMcpServer.mockImplementation(async () => { add('codex'); return [] })
    await fixture.open()
    const shop = { name: 'shop', url: 'https://mcp.example.test/' }
    const half = { ok: false, error: { customerMessage: 'Claude Code、Codex 已完成，Grok 没有成功，请稍后再试' } }
    expect(await fixture.call('connectServer', shop)).toMatchObject(half)
    expect(await fixture.call('connectServer', shop)).toMatchObject(half)

    // 换了地址就是另一个连接，不能拿上次的当成连好了；换回来还认得。
    expect(await fixture.call('connectServer', { ...shop, url: 'https://other.example.test/' })).toMatchObject({ ok: false, error: { customerMessage: '没有连接成功，请核对名称和地址' } })
    expect(await fixture.call('connectServer', shop)).toMatchObject(half)

    // 中间自己移除了的要重新加上。
    connected.delete('codex')
    await fixture.call('refresh')
    await vi.waitFor(() => expect(fixture.item('shop').installs.map(({ toolName }) => toolName)).toEqual(['Claude Code']))
    broken = false
    expect(await fixture.call('connectServer', shop)).toEqual({ ok: true, data: { connected: true } })
    expect([...connected].sort()).toEqual(['claude', 'codex', 'grok'])

    const written = fixture.mutate.mock.calls.length
    expect(await fixture.call('connectServer', shop)).toEqual({ ok: true, data: { connected: true } })
    expect(fixture.mutate).toHaveBeenCalledTimes(written)
    expect(await fixture.call('connectServer', { ...shop, url: 'https://other.example.test/' })).toMatchObject({ ok: false, error: { customerMessage: '已经有同名的了，没有覆盖它' } })
  })

  it('never touches the same name in another project after the work folder was changed', async () => {
    const [shopProject, blogProject] = [path.resolve('/work/shop'), path.resolve('/work/blog')]
    let root = shopProject
    const adding = deferred<void>()
    const fixture = createFixture({
      repositoryRoot: () => root,
      lists: {
        claude: async () => snapshot('claude', [extension('claude', 'mcp', 'orders', { scope: 'project' }), extension('claude', 'mcp', 'mine')]),
        codex: async () => snapshot('codex', []),
      },
      mutate: (input) => (input.action === 'install' ? adding.promise : Promise.resolve()),
    })
    await fixture.open()
    const listed = fixture.item('orders')
    const removal = { itemId: listed.id, installIds: [listed.installs[0].id] }

    root = blogProject
    expect(await fixture.call('removeItem', removal)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', customerMessage: '工作文件夹已更换，请核对新的列表' } })
    // 自己重读一遍；另一个项目里同名的那份是另一个编号，界面手里的旧编号点不到它。
    await vi.waitFor(() => expect(fixture.item('orders').installs[0].id).not.toBe(listed.installs[0].id))
    expect(await fixture.call('removeItem', removal)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(await fixture.call('setEnabled', { ...removal, enabled: false })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(fixture.mutate).not.toHaveBeenCalled()

    // 排着队的时候换了，轮到它时由工具服务按这个文件夹核对，不对就不做。
    await fixture.call('addItem', { itemId: fixture.item('代码审查').id })
    const waiting = fixture.item('orders')
    await fixture.call('removeItem', { itemId: waiting.id, installIds: [waiting.installs[0].id] })
    root = shopProject
    adding.resolve()
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(2))
    expect(fixture.mutate).toHaveBeenLastCalledWith({ provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'orders', scope: 'project', expectedRepositoryRoot: blogProject })

    // 全局的那份跟项目没关系，换了文件夹照样能管。
    const mine = fixture.item('mine')
    root = blogProject
    expect(await fixture.call('removeItem', { itemId: mine.id, installIds: [mine.installs[0].id] })).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(fixture.mutate).toHaveBeenLastCalledWith({ provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'mine', scope: 'user' }))
  })

  it('reads the list again when the page is opened after the work folder was changed', async () => {
    let root = path.resolve('/work/shop')
    const fixture = createFixture({ repositoryRoot: () => root, now: () => 1_000 })
    await fixture.open()
    await fixture.call('getOverview')
    expect(fixture.list).toHaveBeenCalledTimes(3)
    root = path.resolve('/work/blog')
    await fixture.call('getOverview')
    await vi.waitFor(() => expect(fixture.list).toHaveBeenCalledTimes(6))
  })

  it('does one change at a time and does not let an older read cover a newer one', async () => {
    const slow = deferred<ProviderExtensionsSnapshot>()
    const reads: Array<() => Promise<ProviderExtensionsSnapshot>> = [
      async () => snapshot('claude', []),
      () => slow.promise,
      async () => snapshot('claude', [extension('claude', 'plugin', 'code-review@claude-plugins-official')]),
    ]
    const fixture = createFixture({ lists: { claude: () => (reads.shift() ?? (async () => snapshot('claude', [])))() } })
    await fixture.open()
    await fixture.call('refresh')
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    await fixture.call('addItem', { itemId: fixture.item('代码审查').id })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    slow.resolve(snapshot('claude', []))
    await vi.waitFor(() => expect(fixture.list.mock.calls.length).toBeGreaterThanOrEqual(6))
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(fixture.item('代码审查').installs).toHaveLength(1)
  })

  it('refuses extra, missing, and malformed fields', async () => {
    const fixture = createFixture()
    await fixture.open()
    const itemId = fixture.item('GitHub').id
    const installIds = ['0'.repeat(24)]
    for (const [name, input] of [
      ['getOverview', {}], ['refresh', { force: true }],
      ['addItem', undefined], ['addItem', {}], ['addItem', { itemId: 'plugin:../x' }], ['addItem', { itemId, source: 'x@y' }], ['addItem', { itemId, directory: 'C:/' }],
      ['setEnabled', { itemId, installIds }], ['setEnabled', { itemId, installIds, enabled: 1 }], ['setEnabled', { itemId, installIds: [], enabled: true }], ['setEnabled', { itemId, installIds: ['C:/x'], enabled: true }], ['setEnabled', { itemId, installIds, enabled: true, provider: 'claude' }],
      ['removeItem', { itemId }], ['removeItem', { installIds }], ['removeItem', { itemId, installIds, path: 'x' }],
      ['importSkill', {}], ['importSkill', { from: 'url' }], ['importSkill', { from: 'folder', path: 'C:/x' }],
      ['connectServer', { name: 'shop' }], ['connectServer', { name: '--force', url: 'https://a.test/' }], ['connectServer', { name: 'shop', url: 'http://a.test/' }],
      ['connectServer', { name: 'shop', url: 'https://user:pw@a.test/' }], ['connectServer', { name: 'shop', url: 'https://a.test/', headers: {} }],
    ] as const) expect(await fixture.call(name, input), `${name} ${JSON.stringify(input)}`).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.mutate).not.toHaveBeenCalled()
  })

  it('stays silent after it is disposed', async () => {
    const pending = deferred<ProviderExtensionsSnapshot>()
    const fixture = createFixture({ lists: { claude: () => pending.promise } })
    await fixture.call('getOverview')
    fixture.host.dispose()
    pending.resolve(snapshot('claude', []))
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(fixture.events()).toEqual([])
    expect(fixture.handlers.size).toBe(0)
  })
})

describe('the folder handed to a tool', () => {
  let root = ''
  beforeEach(() => { root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-skills-folder-'))) })
  afterEach(async () => { await fs.promises.rm(root, { recursive: true, force: true }) })

  async function choose(chosen: string, home: string): Promise<string | null> {
    const fixture = createFixture({ dependencies: { chooseFolder: async () => chosen, homeDirectory: () => home } })
    await fixture.open()
    const answer = await fixture.call('addItem', { itemId: fixture.item('本地文件').id })
    if (!(answer as { ok: boolean }).ok) {
      expect(answer).toMatchObject({ error: { code: 'FAILED' } })
      expect(fixture.codex.addMcpServer).not.toHaveBeenCalled()
      expect(fixture.mutate).not.toHaveBeenCalled()
      return null
    }
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    return (fixture.codex.addMcpServer.mock.calls as unknown as Array<[{ args: string[] }]>)[0][0].args[2]
  }

  it('is judged by where it really is, not by how it was reached', async () => {
    const home = path.join(root, 'users', 'demo')
    const notes = path.join(home, '资料')
    fs.mkdirSync(notes, { recursive: true })
    for (const [name, target] of [['to-home', home], ['to-users', path.join(root, 'users')], ['to-disk', path.parse(root).root], ['to-notes', notes]]) {
      fs.symlinkSync(target, path.join(root, name), 'junction')
    }
    expect(await choose(path.join(root, 'to-home'), home)).toBeNull()
    expect(await choose(path.join(root, 'to-users'), home)).toBeNull()
    expect(await choose(path.join(root, 'to-disk'), home)).toBeNull()
    // 用户文件夹搬到了别的盘，从新的位置选，或者从旧的位置选，都是整个用户文件夹。
    expect(await choose(home, path.join(root, 'to-home'))).toBeNull()
    expect(await choose(path.join(root, 'to-home'), path.join(root, 'to-home'))).toBeNull()
    expect(await choose(path.join(root, 'gone'), home)).toBeNull()
    // 能选的交出去的是真实位置：判完以后联接再改指别处，工具拿到的还是这一个。
    expect(await choose(path.join(root, 'to-notes'), home)).toBe(notes)
    expect(await choose(notes, path.join(root, 'to-home'))).toBe(notes)
  })

  it.runIf(process.platform === 'win32')('recognizes the home folder written another way', async () => {
    const home = path.join(root, 'demo')
    fs.mkdirSync(path.join(home, '资料'), { recursive: true })
    expect(await choose(`\\\\?\\${home}`, home)).toBeNull()
    expect(await choose(home.toUpperCase(), home)).toBeNull()
  })
})
