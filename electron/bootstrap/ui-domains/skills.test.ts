import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ActiveProviderId } from '../../catalog'
import type { SkillDto } from '../../codex-extensions'
import { parseCuratedCatalog } from '../../curated-extension-catalog'
import type { ProviderExtensionItem, ProviderExtensionMutation, ProviderExtensionsSnapshot } from '../../provider-extensions'
import type { SkillsDomainEvent, SkillsOverview } from '../../ui-bridge/core/skills-contract'
import { skillsDomain } from '../../ui-bridge/domains/skills'
import { createDomainFixture, deferred } from './domain-fixture.test-support'
import { createSkillsRuntime, describeSkillFailure, isTooBroadFolder, type SkillsDependencies } from './skills'
import { buildSkillsTable, summarizeToolResults } from './skills-model'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: {}, app: {}, dialog: {} }))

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
} = {}) {
  const lists: Record<ActiveProviderId, () => Promise<ProviderExtensionsSnapshot>> = {
    claude: async () => snapshot('claude', [extension('claude', 'mcp', 'github', { operations: { install: true, uninstall: true, enable: false, disable: false, update: false } })]),
    codex: async () => snapshot('codex', [extension('codex', 'skill', skillPath, { name: 'report' })]),
    grok: async () => snapshot('grok', []),
    ...overrides.lists,
  }
  const mutate = vi.fn(overrides.mutate ?? (async () => undefined))
  const codex = {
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
    parts: { hostOptions: { extensionService: codex, providerExtensionService: { list, mutate } } as never },
    create: (environment) => createSkillsRuntime(environment, dependencies, overrides.now),
  })
  const events = () => fixture.events() as SkillsDomainEvent[]
  const latest = (): SkillsOverview => events().flatMap((event) => (event.type === 'changed' ? [event.overview] : [])).at(-1)!
  return {
    ...fixture, codex, mutate, list, discardArchives, lists, latest,
    finished: () => events().filter((event) => event.type === 'finished'),
    item: (name: string) => latest().items.find((entry) => entry.name === name)!,
    async open() {
      await fixture.call('getOverview')
      await vi.waitFor(() => expect(events().length).toBeGreaterThan(0))
    },
  }
}

describe('skills table', () => {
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
    expect(table.problems).toEqual(['Claude Code 里装了什么暂时读不到', 'Codex 的连接没有读全'])
    expect(table.items.find(({ name }) => name === 'GitHub')?.addsTo).toEqual(['Codex'])
  })

  it('says which tools worked and which did not', () => {
    const words = { done: '已添加', failed: '没有成功' }
    expect(summarizeToolResults(['claude'], [], words)).toEqual({ ok: true, message: '已添加' })
    expect(summarizeToolResults([], ['codex'], words)).toEqual({ ok: false, message: '没有成功' })
    expect(summarizeToolResults(['claude'], ['codex', 'grok'], words)).toEqual({ ok: false, message: 'Claude Code 已完成，Codex、Grok 没有成功，请稍后再试' })
  })
})

describe('skills safety helpers', () => {
  it('refuses a whole disk or the home folder', () => {
    const home = 'C:\\Users\\demo'
    for (const folder of ['C:\\', 'C:\\Users', 'C:\\Users\\demo', 'relative']) expect(isTooBroadFolder(folder, home, path.win32), folder).toBe(true)
    for (const folder of ['C:\\Users\\demo\\资料', 'D:\\工作']) expect(isTooBroadFolder(folder, home, path.win32), folder).toBe(false)
    expect(isTooBroadFolder('/', '/home/demo', path.posix)).toBe(true)
    expect(isTooBroadFolder('/home/demo/a', '/home/demo', path.posix)).toBe(false)
  })

  it('never repeats raw errors to the customer', () => {
    expect(describeSkillFailure(new Error('spawn EPERM C:\\Users\\demo'), '没有做成')).toBe('没有做成')
    expect(describeSkillFailure(new Error('Skill 已存在：report'), '没有做成')).toBe('已经有同名的了，没有覆盖它')
    expect(describeSkillFailure('x', '没有做成')).toBe('没有做成')
  })
})

describe('skills domain', () => {
  it('answers at once and sends the list when it has been read, signed in or not', async () => {
    const pending = deferred<ProviderExtensionsSnapshot>()
    const fixture = createFixture({ lists: { grok: () => pending.promise } })
    expect(await fixture.call('getOverview')).toEqual({ ok: true, data: { ready: false, items: [], problems: [], hasTools: false } })
    pending.resolve(snapshot('grok', []))
    await vi.waitFor(() => expect(fixture.latest()).toMatchObject({ ready: true, hasTools: true, problems: [] }))
    fixture.finishSwitch(null)
    expect(await fixture.call('getOverview')).toMatchObject({ ok: true, data: { ready: true } })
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
    expect(fixture.host.activeWork()).toEqual([{ label: '插件和技能', count: 1, mayCost: false }])
    installing.resolve()
    await vi.waitFor(() => expect(fixture.finished()).toEqual([{ type: 'finished', ok: true, message: '已添加“代码审查”' }]))
    expect(fixture.mutate).toHaveBeenCalledExactlyOnceWith({ provider: 'claude', kind: 'plugin', action: 'install', source: 'code-review@claude-plugins-official' })
    expect(fixture.item('代码审查').busy).toBe(false)
    expect(fixture.host.activeWork()).toEqual([])
  })

  it('asks for a folder first and adds nothing when the customer cancels or picks too much', async () => {
    const chooseFolder = vi.fn<SkillsDependencies['chooseFolder']>().mockResolvedValueOnce(null).mockResolvedValueOnce(path.resolve('/')).mockResolvedValue(path.resolve('/home/demo/资料'))
    const fixture = createFixture({ dependencies: { chooseFolder } })
    await fixture.open()
    const { id } = fixture.item('本地文件')
    expect(await fixture.call('addItem', { itemId: id })).toEqual({ ok: true, data: { started: false } })
    expect(await fixture.call('addItem', { itemId: id })).toMatchObject({ ok: false, error: { code: 'FAILED' } })
    expect(fixture.codex.addMcpServer).not.toHaveBeenCalled()
    expect(await fixture.call('addItem', { itemId: id })).toEqual({ ok: true, data: { started: true } })
    await vi.waitFor(() => expect(fixture.finished()).toHaveLength(1))
    expect(fixture.codex.addMcpServer).toHaveBeenCalledExactlyOnceWith({ name: 'files', type: 'stdio', command: 'npx', args: ['-y', 'server', path.resolve('/home/demo/资料')], env: {} })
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
    const fixture = createFixture({ lists: { claude: async () => snapshot('claude', [extension('claude', 'plugin', 'mine@market', { scope: 'local' })]) } })
    await fixture.open()
    const mine = fixture.item('mine@market')
    await fixture.call('removeItem', { itemId: mine.id, installIds: [mine.installs[0].id] })
    await vi.waitFor(() => expect(fixture.mutate).toHaveBeenCalledExactlyOnceWith({ provider: 'claude', kind: 'plugin', action: 'uninstall', id: 'mine@market', scope: 'local' }))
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
