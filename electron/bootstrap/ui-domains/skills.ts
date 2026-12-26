import path from 'node:path'
import { app, dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import type { ActiveProviderId } from '../../catalog'
import type { CodexExtensionService } from '../../codex-extensions'
import { buildCuratedMcp, readBundledCuratedCatalog, type CuratedCatalogItem } from '../../curated-extension-catalog'
import type { ProviderExtensionService, ProviderMcpInstallConfiguration } from '../../provider-extensions'
import { discardSkillArchiveExtractions, extractSkillArchive } from '../../skill-archive'
import type { UiResult } from '../../ui-bridge/core/common'
import type { SkillsDomainEvent, SkillsDomainService, SkillsErrorCode, SkillsOverview } from '../../ui-bridge/core/skills-contract'
import {
  buildSkillsTable,
  providersByName,
  skillToolNames,
  summarizeToolResults,
  type InstalledCopy,
  type InstalledTools,
  type SkillsTable,
  type ToolReadings,
} from './skills-model'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export interface SkillsDependencies {
  readCatalog(): Promise<readonly CuratedCatalogItem[]>
  /** fresh：客户点了重新读取，或者刚打开这一页，不拿上次检测的结果凑。 */
  readTools(fresh: boolean): Promise<InstalledTools>
  chooseFolder(title: string): Promise<string | null>
  chooseArchive(): Promise<string | null>
  extractArchive(archivePath: string): Promise<string>
  discardArchives(): Promise<void>
  homeDirectory(): string
}

const staleAfterMs = 30_000

type ExtensionServices = {
  readonly codex: Pick<CodexExtensionService,
    'addMcpServer' | 'removeMcpServer' | 'listSkills' | 'importSkill' | 'setSkillEnabled' | 'uninstallSkill' | 'setPluginEnabled'>
  readonly providers: Pick<ProviderExtensionService, 'list' | 'mutate'>
}

function failure(code: SkillsErrorCode, customerMessage: string, retryable = false): UiResult<never, SkillsErrorCode> {
  return { ok: false, error: { code, customerMessage, retryable } }
}

async function openDialog(mainWindow: () => BrowserWindow | null, options: OpenDialogOptions): Promise<string | null> {
  const parent = mainWindow()
  const result = parent && !parent.isDestroyed() ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
  return result.canceled ? null : result.filePaths[0] ?? null
}

function createDependencies(environment: UiDomainEnvironment): SkillsDependencies {
  const { systemService, mainWindow, hostOptions } = environment
  const archiveDirectory = hostOptions.skillArchiveDirectory ?? path.join(environment.userDataDirectory, 'skill-archives')
  return {
    readCatalog: () => readBundledCuratedCatalog(app.getAppPath()),
    async readTools(fresh) {
      const snapshot = (fresh ? null : await systemService.cachedScan().catch(() => null)) ?? await systemService.scanSystem(false)
      const commandLine = (['claude', 'codex', 'grok'] as const).filter((provider) => snapshot.clis[provider].installed)
      return {
        pluginProviders: commandLine,
        providers: (['claude', 'codex', 'grok'] as const).filter((provider) => (
          commandLine.includes(provider) || (provider === 'codex' && snapshot.desktopApps.codex.installed)
        )),
      }
    },
    chooseFolder: (title) => openDialog(mainWindow, { title, properties: ['openDirectory', 'createDirectory'] }),
    chooseArchive: () => openDialog(mainWindow, { title: '选择技能压缩包', properties: ['openFile'], filters: [{ name: 'zip 压缩包', extensions: ['zip'] }] }),
    extractArchive: async (archivePath) => (await extractSkillArchive(archivePath, archiveDirectory)).directory,
    discardArchives: () => discardSkillArchiveExtractions(archiveDirectory),
    homeDirectory: () => hostOptions.homeDirectory?.() ?? app.getPath('home'),
  }
}

/** 给 AI 读写的文件夹不许是整个盘、也不许是装着用户目录的那几层：里面什么都能删，而且不进回收站。 */
export function isTooBroadFolder(directory: string, home: string, paths: Pick<typeof path, 'resolve' | 'parse' | 'relative' | 'isAbsolute'> = path): boolean {
  if (!paths.isAbsolute(directory)) return true
  const resolved = paths.resolve(directory)
  if (resolved === paths.parse(resolved).root) return true
  const relative = paths.relative(resolved, paths.resolve(home))
  return relative === '' || (!relative.startsWith('..') && !paths.isAbsolute(relative))
}

/** 只认几种客户自己能处理的原因，别的不照搬原话：里面常有英文报错和本机路径。 */
export function describeSkillFailure(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : ''
  if (/已存在|已有同名|already exists/i.test(message)) return '已经有同名的了，没有覆盖它'
  if (/缺少 SKILL\.md|未找到技能/.test(message)) return '这里面没有找到技能，需要有一个 SKILL.md 文件'
  if (/包含多个技能/.test(message)) return '压缩包里有多个技能，每次只能导入一个'
  if (/过大|超过安全限制/.test(message)) return '内容太大，没有导入'
  if (/符号链接|硬链接|不安全的内容|目录联接/.test(message)) return '里面有链接到别处的文件，为了安全没有导入'
  if (/损坏、设有密码/.test(message)) return '压缩包打不开，可能已损坏或设有密码'
  return fallback
}

export function createSkillsRuntime(
  environment: UiDomainEnvironment,
  dependencies: SkillsDependencies = createDependencies(environment),
  now: () => number = Date.now,
): UiDomainRuntime<SkillsDomainService> | null {
  const { extensionService, providerExtensionService } = environment.hostOptions
  if (!extensionService || !providerExtensionService) return null
  const services: ExtensionServices = { codex: extensionService, providers: providerExtensionService }
  const { runtimeLog } = environment
  const listeners = new Set<(event: SkillsDomainEvent) => void>()
  const busy = new Set<string>()
  let catalog: readonly CuratedCatalogItem[] = []
  let tools: InstalledTools = { providers: [], pluginProviders: [] }
  let readings: ToolReadings = {}
  let table: SkillsTable = buildSkillsTable({}, [], tools)
  let ready = false
  let readAt = 0
  let loadProblem: string | null = null
  let reading: Promise<void> | null = null
  let readAgain = false
  const readEpochs = new Map<ActiveProviderId, number>()
  let working = 0
  let choosing = false
  let disposed = false
  // 一件做完再做下一件：同时改一个工具的配置，后写的会盖掉先写的。
  let tail: Promise<void> = Promise.resolve()

  function emit(event: SkillsDomainEvent): void {
    if (disposed) return
    for (const listener of [...listeners]) listener(event)
  }

  function overview(): SkillsOverview {
    return {
      ready,
      items: table.items,
      problems: loadProblem ? [loadProblem, ...table.problems] : table.problems,
      hasTools: tools.providers.length > 0,
    }
  }

  function rebuild(): void {
    table = buildSkillsTable(readings, catalog, tools, busy)
    emit({ type: 'changed', overview: overview() })
  }

  async function readTool(provider: ActiveProviderId): Promise<void> {
    // 装完之后读的那次可能比装之前就在读的先回来，旧的不能盖住新的。
    const epoch = (readEpochs.get(provider) ?? 0) + 1
    readEpochs.set(provider, epoch)
    try {
      const [snapshot, nativeSkills] = await Promise.all([
        services.providers.list(provider),
        // 这份读不出来时技能照样列着，只是不给开关和移除。
        provider === 'codex' ? services.codex.listSkills().catch(() => undefined) : undefined,
      ])
      if (readEpochs.get(provider) !== epoch) return
      readings = { ...readings, [provider]: { snapshot, ...(nativeSkills ? { nativeSkills } : {}) } }
    } catch (error) {
      runtimeLog.exception('main', 'skills.read-failed', error, { provider })
      if (readEpochs.get(provider) === epoch) readings = { ...readings, [provider]: 'failed' }
    }
  }

  async function readAll(fresh: boolean): Promise<void> {
    loadProblem = null
    if (catalog.length === 0) {
      // 清单读不出来不挡着看自己装的。
      catalog = await dependencies.readCatalog().catch((error: unknown) => {
        runtimeLog.exception('main', 'skills.catalog-failed', error)
        return []
      })
    }
    try {
      tools = await dependencies.readTools(fresh)
    } catch (error) {
      runtimeLog.exception('main', 'skills.tools-failed', error)
      loadProblem = '暂时没查出这台电脑上装了哪些工具'
      return
    }
    readings = Object.fromEntries(Object.entries(readings).filter(([provider]) => tools.providers.some((id) => id === provider)))
    await Promise.all(tools.providers.map(readTool))
  }

  function startReading(fresh: boolean): void {
    if (reading) {
      readAgain ||= fresh
      return
    }
    reading = readAll(fresh)
      .catch((error: unknown) => runtimeLog.exception('main', 'skills.refresh-failed', error))
      .finally(() => {
        reading = null
        ready = true
        readAt = now()
        if (disposed) return
        rebuild()
        if (readAgain) {
          readAgain = false
          startReading(true)
        }
      })
  }

  /** 登记一件后台的事：做完重读动过的那几个工具，再说结果。 */
  function schedule(itemId: string | null, providers: readonly ActiveProviderId[], work: () => Promise<{ readonly ok: boolean; readonly message: string }>): Promise<{ readonly ok: boolean; readonly message: string }> {
    if (itemId) busy.add(itemId)
    working += 1
    rebuild()
    const run = tail.then(async () => {
      let result: { readonly ok: boolean; readonly message: string }
      try {
        result = await work()
      } catch (error) {
        runtimeLog.exception('main', 'skills.action-failed', error)
        result = { ok: false, message: describeSkillFailure(error, '没有做成，请稍后再试') }
      }
      if (!disposed) await Promise.all(providers.map(readTool))
      if (itemId) busy.delete(itemId)
      working -= 1
      rebuild()
      return result
    })
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  function report(run: Promise<{ readonly ok: boolean; readonly message: string }>): void {
    void run.then((result) => emit({ type: 'finished', ...result }))
  }

  /** 一个工具没成不耽误另外几个，成了哪几个照实说。 */
  async function forEachTool(
    providers: readonly ActiveProviderId[],
    event: string,
    words: { readonly done: string; readonly failed: string },
    run: (provider: ActiveProviderId) => Promise<unknown>,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    const done: ActiveProviderId[] = []
    const failed: ActiveProviderId[] = []
    let reason = words.failed
    for (const provider of providers) {
      try {
        await run(provider)
        done.push(provider)
      } catch (error) {
        runtimeLog.exception('main', event, error, { provider })
        reason = describeSkillFailure(error, words.failed)
        failed.push(provider)
      }
    }
    return summarizeToolResults(done, failed, { done: words.done, failed: reason })
  }

  async function addConnection(provider: ActiveProviderId, name: string, mcp: ProviderMcpInstallConfiguration): Promise<void> {
    // Codex 的连接直接写它自己的配置，只装了桌面端也能加。
    if (provider === 'codex') await services.codex.addMcpServer({ name, ...mcp })
    else await services.providers.mutate({ provider, kind: 'mcp', action: 'install', id: name, scope: 'user', mcp })
  }

  async function removeCopy({ provider, item, nativeSkillPath }: InstalledCopy): Promise<void> {
    if (provider === 'codex' && item.kind === 'skill') {
      if (!nativeSkillPath) throw new Error('技能的位置已经变了')
      await services.codex.uninstallSkill(nativeSkillPath)
      return
    }
    if (provider === 'codex' && item.kind === 'mcp') {
      await services.codex.removeMcpServer(item.id)
      return
    }
    await services.providers.mutate({ provider, kind: item.kind, action: 'uninstall', id: item.id, ...copyScope(item.scope) })
  }

  async function toggleCopy({ provider, item, nativeSkillPath }: InstalledCopy, enabled: boolean): Promise<void> {
    if (provider === 'codex' && item.kind === 'skill') {
      if (!nativeSkillPath) throw new Error('技能的位置已经变了')
      await services.codex.setSkillEnabled(nativeSkillPath, enabled)
      return
    }
    if (provider === 'codex' && item.kind === 'plugin') {
      await services.codex.setPluginEnabled(item.id, enabled)
      return
    }
    await services.providers.mutate({ provider, kind: item.kind, action: enabled ? 'enable' : 'disable', id: item.id, ...copyScope(item.scope) })
  }

  /** 编号要都属于这一条、而且真的能这样做；界面手里那份可能已经旧了。 */
  function findCopies(itemId: string, installIds: readonly string[], allowed: 'canToggle' | 'canRemove'): InstalledCopy[] | null {
    const item = table.items.find(({ id }) => id === itemId)
    const copies = installIds.map((installId) => (
      item?.installs.some((install) => install.id === installId && install[allowed]) ? table.copies.get(installId) : undefined
    ))
    return copies.every((copy) => copy !== undefined) ? copies : null
  }

  function findIdle(itemId: string): UiResult<never, SkillsErrorCode> | null {
    if (!table.items.some(({ id }) => id === itemId)) return failure('NOT_FOUND', '列表已经变了，请重新读取')
    return busy.has(itemId) ? failure('BUSY', '这一项还在处理，请稍等') : null
  }

  return {
    service: {
      async getOverview() {
        // 客户可能刚在别处装了工具，隔一会儿再打开这一页时在后台重读一遍，屏幕上先留着原来的。
        if (!ready || now() - readAt > staleAfterMs) startReading(false)
        return { ok: true, data: overview() }
      },
      async refresh() {
        startReading(true)
        return { ok: true, data: { started: true } }
      },
      async addItem({ itemId }) {
        const refused = findIdle(itemId)
        if (refused) return refused
        const curated = table.curated.get(itemId)
        const item = table.items.find(({ id }) => id === itemId)
        if (!curated || !item) return failure('NOT_FOUND', '列表已经变了，请重新读取')
        const providers = providersByName(item.addsTo)
        if (providers.length === 0) return failure('NO_TOOL', '这台电脑上还没有能使用它的工具')
        let directory: string | null = null
        if (curated.needsFolder) {
          if (choosing) return failure('BUSY', '请先在打开的窗口里选好文件夹')
          choosing = true
          try {
            directory = await dependencies.chooseFolder(`选择给“${curated.name}”使用的文件夹`)
          } finally {
            choosing = false
          }
          if (directory === null) return { ok: true, data: { started: false } }
          if (isTooBroadFolder(directory, dependencies.homeDirectory())) return failure('FAILED', '请选一个具体的文件夹，不要选整个磁盘或整个用户文件夹')
          if (busy.has(itemId)) return failure('BUSY', '这一项还在处理，请稍等')
        }
        const { plan } = curated
        report(schedule(itemId, providers, () => forEachTool(providers, 'skills.add-failed', {
          done: curated.requiresAccount ? `已添加“${curated.name}”，第一次使用时要在工具里登录` : `已添加“${curated.name}”`,
          failed: `“${curated.name}”没有添加成功，请检查网络后再试`,
        }, (provider) => (plan.type === 'plugin'
          ? services.providers.mutate({ provider, kind: 'plugin', action: 'install', source: plan.source })
          : addConnection(provider, curated.id, buildCuratedMcp(plan.mcp, directory))))))
        return { ok: true, data: { started: true } }
      },
      async setEnabled({ itemId, installIds, enabled }) {
        const refused = findIdle(itemId)
        if (refused) return refused
        const copies = findCopies(itemId, installIds, 'canToggle')
        if (!copies) return failure('NOT_FOUND', '列表已经变了，请重新读取')
        const name = table.items.find(({ id }) => id === itemId)?.name ?? ''
        report(schedule(itemId, [...new Set(copies.map(({ provider }) => provider))], () => eachCopy(copies, 'skills.toggle-failed', {
          done: enabled ? `已启用“${name}”，重新打开工具后生效` : `已停用“${name}”，重新打开工具后生效`,
          failed: `“${name}”没有改成，请稍后再试`,
        }, (copy) => toggleCopy(copy, enabled))))
        return { ok: true, data: { started: true } }
      },
      async removeItem({ itemId, installIds }) {
        const refused = findIdle(itemId)
        if (refused) return refused
        const copies = findCopies(itemId, installIds, 'canRemove')
        if (!copies) return failure('NOT_FOUND', '列表已经变了，请重新读取')
        const name = table.items.find(({ id }) => id === itemId)?.name ?? ''
        report(schedule(itemId, [...new Set(copies.map(({ provider }) => provider))], () => eachCopy(copies, 'skills.remove-failed', {
          done: `已移除“${name}”`,
          failed: `“${name}”没有移除成功，请稍后再试`,
        }, removeCopy)))
        return { ok: true, data: { started: true } }
      },
      async importSkill({ from }) {
        if (choosing) return failure('BUSY', '请先在打开的窗口里选好')
        const targets = tools.providers
        if (targets.length === 0) return failure('NO_TOOL', '请先安装 Claude Code、Codex 或 Grok')
        let chosen: string | null
        choosing = true
        try {
          chosen = from === 'folder' ? await dependencies.chooseFolder('选择技能文件夹') : await dependencies.chooseArchive()
        } finally {
          choosing = false
        }
        if (chosen === null) return { ok: true, data: { started: false } }
        const source = chosen
        report(schedule(null, targets, async () => {
          try {
            const directory = from === 'folder' ? source : await dependencies.extractArchive(source)
            const readable = targets.filter((provider) => {
              const read = readings[provider]
              return provider === 'codex' || (read !== undefined && read !== 'failed' && read.snapshot.capabilities.skill.install !== false)
            })
            if (readable.length === 0) return { ok: false, message: '没有能装技能的工具，请重新读取后再试' }
            return await forEachTool(readable, 'skills.import-failed', {
              done: `技能已导入 ${readable.map((provider) => skillToolNames[provider]).join('、')}`,
              failed: '技能没有导入成功，请检查文件夹后再试',
            }, (provider) => (provider === 'codex'
              ? services.codex.importSkill({ sourcePath: directory, scope: 'user' })
              : services.providers.mutate({ provider, kind: 'skill', action: 'install', source: directory, scope: 'user' })))
          } finally {
            if (from === 'archive') await dependencies.discardArchives().catch((error: unknown) => runtimeLog.exception('main', 'skills.discard-failed', error))
          }
        }))
        return { ok: true, data: { started: true } }
      },
      async connectServer({ name, url }) {
        const targets = tools.providers
        if (targets.length === 0) return failure('NO_TOOL', '请先安装 Claude Code、Codex 或 Grok')
        // 推荐清单里的名字留给清单自己用，占了以后那一条会显示成已经添加。
        if (catalog.some((item) => item.id === name)) return failure('FAILED', '这个名称不能用，请换一个')
        const result = await schedule(null, targets, () => forEachTool(targets, 'skills.connect-failed', {
          done: '已连接',
          failed: '没有连接成功，请核对名称和地址',
        }, (provider) => addConnection(provider, name, { type: 'http', url })))
        return result.ok ? { ok: true, data: { connected: true } } : failure('FAILED', result.message)
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    activeWork: () => [{ label: '插件和技能', count: working, mayCost: false }],
    dispose() {
      disposed = true
      listeners.clear()
    },
  }

  /** 同一个工具里可能有两份（全部项目、当前项目），有一份没成就算这个工具没成。 */
  function eachCopy(
    copies: readonly InstalledCopy[],
    event: string,
    words: { readonly done: string; readonly failed: string },
    run: (copy: InstalledCopy) => Promise<void>,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    return forEachTool([...new Set(copies.map(({ provider }) => provider))], event, words, async (provider) => {
      for (const copy of copies.filter((entry) => entry.provider === provider)) await run(copy)
    })
  }
}

function copyScope(scope: InstalledCopy['item']['scope']): { readonly scope?: 'user' | 'project' | 'local' | 'workspace' } {
  // 项目里那一份不带着它自己的范围回去，工具会按默认去改同名的全局那份。
  return scope === 'user' || scope === 'project' || scope === 'local' || scope === 'workspace' ? { scope } : {}
}
