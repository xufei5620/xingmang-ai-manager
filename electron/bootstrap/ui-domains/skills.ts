import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { app, dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import { activeProviderIds, type ActiveProviderId } from '../../catalog'
import { skillRemovalMessages, type CodexExtensionService, type SkillDto } from '../../codex-extensions'
import { buildCuratedMcp, readBundledCuratedCatalog, type CuratedCatalogItem } from '../../curated-extension-catalog'
import { isPlainSkillName } from '../../native-chat/skill-names'
import type { ProviderExtensionMutation, ProviderExtensionService, ProviderMcpInstallConfiguration } from '../../provider-extensions'
import { discardSkillArchiveExtractions, extractSkillArchive } from '../../skill-archive'
import type { UiResult } from '../../ui-bridge/core/common'
import type { SkillForChat, SkillsDomainEvent, SkillsDomainService, SkillsErrorCode, SkillsOverview } from '../../ui-bridge/core/skills-contract'
import {
  buildSkillsTable,
  describeIncompleteList,
  providersByName,
  skillToolNames,
  summarizeToolResults,
  type InstalledCopy,
  type InstalledTools,
  type SavedCodexConnection,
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
const projectChanged = '工作文件夹已更换，请核对新的列表'
// 导入时还没有列表项编号，两种来源用同一个编号排队、显示进度。
const importKey = 'import'

type ExtensionServices = {
  readonly codex: Pick<CodexExtensionService,
    'listMcpServers' | 'addMcpServer' | 'removeMcpServer' | 'listSkills' | 'importSkill' | 'setSkillEnabled' | 'uninstallSkill' | 'setPluginEnabled'>
  readonly providers: Pick<ProviderExtensionService, 'list' | 'applyMutation' | 'getRepositoryRoot'>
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
      const snapshot = fresh ? null : await systemService.cachedScan({ startScan: false }).catch(() => null)
      const { commandLine, codexDesktop } = snapshot
        ? { commandLine: activeProviderIds.filter((id) => snapshot.clis[id].installed), codexDesktop: snapshot.desktopApps.codex.installed }
        : await systemService.inspectExtensionTools()
      return {
        pluginProviders: commandLine,
        providers: activeProviderIds.filter((id) => commandLine.includes(id) || (id === 'codex' && codexDesktop)),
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
export function isTooBroadFolder(directory: string, home: string, paths: Pick<typeof path, 'resolve' | 'parse' | 'relative' | 'isAbsolute' | 'sep'> = path): boolean {
  if (!paths.isAbsolute(directory)) return true
  const resolved = paths.resolve(directory)
  if (resolved === paths.parse(resolved).root) return true
  // Mac 上别的盘都挂在 /Volumes 下面。
  if (paths.sep === '/' && /^\/Volumes(?:\/[^/]+)?$/.test(resolved)) return true
  const relative = paths.relative(resolved, paths.resolve(home))
  return relative === '' || (!relative.startsWith('..') && !paths.isAbsolute(relative))
}

// 不用 fs.promises.realpath：它会把映射出来的盘换成网络地址，在有些虚拟盘上还会直接报错。
const readRealPath = promisify(fs.realpath)

/** 同一个文件夹换几种写法，在盘上还是同一个编号。有的盘不给编号，那就只比路径。 */
async function readFolderIdentity(directory: string): Promise<string | null> {
  const stats = await fs.promises.stat(directory, { bigint: true }).catch(() => null)
  return stats && stats.ino !== 0n ? `${stats.dev}:${stats.ino}` : null
}

/**
 * 按真实位置判断能不能交给 AI：选的可能是个联接，用户文件夹也可能搬到了别的盘，只看路径会把整个用户文件夹放过去。
 * 能交的给真实位置，判完以后联接再改指别处也不算数；不能交的、打不开的给 null。
 */
export async function resolveGrantedFolder(chosen: string, home: string): Promise<string | null> {
  const [folder, realHome] = await Promise.all([readRealPath(chosen).catch(() => null), readRealPath(home).catch(() => home)])
  if (folder === null || [chosen, folder].some((directory) => isTooBroadFolder(directory, home) || isTooBroadFolder(directory, realHome))) return null
  const identity = await readFolderIdentity(folder)
  for (let above = realHome; ; above = path.dirname(above)) {
    if (identity !== null && identity === await readFolderIdentity(above)) return null
    if (above === path.dirname(above)) return folder
  }
}

/** 只认几种客户自己能处理的原因，别的不照搬原话：里面常有英文报错和本机路径。 */
export function describeSkillFailure(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : ''
  if (message === '原工作文件夹已不存在，请重新选择文件夹。') return message
  const recovery = Object.values(skillRemovalMessages).find((value) => message === value)
  if (recovery) return recovery
  if (/工作文件夹已更换/.test(message)) return projectChanged
  if (/已存在|已有同名|already exists/i.test(message)) return '已经有同名的了，没有覆盖它'
  if (/缺少 SKILL\.md|未找到技能/.test(message)) return '这里面没有找到技能，需要有一个 SKILL.md 文件'
  if (/包含多个技能/.test(message)) return '压缩包里有多个技能，每次只能导入一个'
  if (/过大|超过安全限制/.test(message)) return '内容太大，没有导入'
  if (/符号链接|硬链接|不安全的内容|目录联接/.test(message)) return '里面有链接到别处的文件，为了安全没有导入'
  if (/是空文件/.test(message)) return '压缩包是空文件，没有内容'
  if (/损坏、设有密码/.test(message)) return '压缩包打不开，可能已损坏或设有密码'
  return fallback
}

/**
 * 名字和说明是写技能的人写的：名字不是一行平常文字的不列，说明去掉换行和看不见的字符。位置不给界面。
 * 只列客户自己装的。项目里的那些只在那个文件夹里有，这里还不知道对话会在哪个文件夹。
 */
export function listSkillsForChat(skills: readonly SkillDto[]): SkillForChat[] {
  const listed = new Map<string, SkillForChat>()
  for (const { name, description, scope, enabled } of skills) {
    if (scope !== 'user' || !enabled || !isPlainSkillName(name) || listed.has(name)) continue
    listed.set(name, { id: name, name, summary: [...description.replace(/[\s\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim()].slice(0, 200).join('') })
  }
  return [...listed.values()]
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
  let savedCodexConnections: readonly SavedCodexConnection[] = []
  let table: SkillsTable = buildSkillsTable({}, [], tools)
  let ready = false
  let readAt = 0
  let loadProblem: string | null = null
  let reading: { readonly fresh: boolean; readonly problems: readonly string[] } | null = null
  let readAgain = false
  const readEpochs = new Map<ActiveProviderId, number>()
  let working = 0
  let choosing = false
  let disposed = false
  // 一件做完再做下一件：同时改一个工具的配置，后写的会盖掉先写的。
  let tail: Promise<void> = Promise.resolve()
  /** 这次打开软件以来写进各个工具的连接：哪个工具的哪个名称，写的是哪个地址。 */
  const written = new Map<string, string>()

  function emit(event: SkillsDomainEvent): void {
    if (disposed) return
    for (const listener of [...listeners]) listener(event)
  }

  function overview(): SkillsOverview {
    return {
      ready,
      items: table.items,
      problems: reading?.problems ?? (loadProblem ? [loadProblem, ...table.problems] : table.problems),
      hasTools: tools.providers.length > 0,
      ...(ready && reading ? { refreshing: true } : {}),
      ...(busy.has(importKey) ? { importing: true } : {}),
    }
  }

  function rebuild(): void {
    table = buildSkillsTable(readings, catalog, tools, busy, savedCodexConnections)
    emit({ type: 'changed', overview: overview() })
  }

  async function readTool(provider: ActiveProviderId): Promise<void> {
    // 装完之后读的那次可能比装之前就在读的先回来，旧的不能盖住新的。
    const epoch = (readEpochs.get(provider) ?? 0) + 1
    readEpochs.set(provider, epoch)
    // 跟下面那一遍列表是同一刻的，中间换了文件夹，这一遍也还是照这个文件夹读的。
    const projectRoot = services.providers.getRepositoryRoot()
    try {
      const [snapshot, nativeSkills] = await Promise.all([
        services.providers.list(provider, { checkUpdates: false }),
        // 这份读不出来时技能照样列着，只是不给开关和移除。
        provider === 'codex' ? services.codex.listSkills().catch(() => undefined) : undefined,
      ])
      if (readEpochs.get(provider) !== epoch) return
      readings = { ...readings, [provider]: { snapshot, projectRoot, ...(nativeSkills ? { nativeSkills } : {}) } }
    } catch (error) {
      runtimeLog.exception('main', 'skills.read-failed', error, { provider })
      if (readEpochs.get(provider) === epoch) readings = { ...readings, [provider]: 'failed' }
    }
  }

  // 没有命令行也没有桌面端时，只看用户配置里的连接，不把 Codex 加进能写入的工具名单。
  async function readSavedCodexConnections(): Promise<void> {
    try {
      const servers = await services.codex.listMcpServers()
      savedCodexConnections = servers.filter(({ origin }) => origin === 'user').map(({ name, enabled }) => ({ name, enabled }))
    } catch (error) {
      runtimeLog.exception('main', 'skills.read-failed', error, { provider: 'codex' })
      loadProblem = describeIncompleteList('codex', 'mcp')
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
    savedCodexConnections = []
    const reads = tools.providers.map(readTool)
    if (!tools.providers.includes('codex')) reads.push(readSavedCodexConnections())
    await Promise.all(reads)
  }

  /** 现在这张表里有在另一个工作文件夹里读的。 */
  function isAnotherProject(): boolean {
    const projectRoot = services.providers.getRepositoryRoot()
    return Object.values(readings).some((read) => read !== 'failed' && read.projectRoot !== projectRoot)
  }

  function startReading(fresh: boolean): void {
    if (reading) {
      // 同一轮重读只做一次；先前只读了缓存、这次客户明确要求重新检测时才补一轮。
      readAgain ||= fresh && !reading.fresh
      return
    }
    const projectRoot = services.providers.getRepositoryRoot()
    reading = { fresh, problems: overview().problems }
    if (ready) emit({ type: 'changed', overview: overview() })
    void readAll(fresh)
      .catch((error: unknown) => runtimeLog.exception('main', 'skills.refresh-failed', error))
      .finally(() => {
        reading = null
        if (disposed) return
        // 初次读取时还没有旧表能比对，工作文件夹变过也要补读，不发出中间那份。
        if (readAgain || services.providers.getRepositoryRoot() !== projectRoot) {
          readAgain = false
          startReading(true)
          return
        }
        ready = true
        readAt = now()
        rebuild()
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
      if (!disposed) await Promise.all(providers.filter((provider) => tools.providers.includes(provider)).map(readTool))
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

  // 选择文件、解压和等待上一个工具都可能很久。只核实原本选中的工具，不能顺手给后来装的也写一份。
  async function checkBeforeWrite(provider: ActiveProviderId, needsCli: boolean): Promise<string | null> {
    let installed: InstalledTools
    try {
      installed = await dependencies.readTools(true)
    } catch (error) {
      runtimeLog.exception('main', 'skills.tools-failed', error)
      return '暂时无法确定工具是否还在，请重新读取后再试'
    }
    if (disposed) return '操作已取消'
    if ((needsCli ? installed.pluginProviders : installed.providers).includes(provider)) return null
    // 进行中的重读也可能是在卸载前开始的，不能只等它完成。
    if (reading) readAgain = true
    else startReading(true)
    return `未检测到 ${skillToolNames[provider]}${needsCli ? ' 命令行工具' : ''}，请重新读取后再试`
  }

  /** 一个工具没成不耽误另外几个，成了哪几个照实说。 */
  async function forEachTool(
    providers: readonly ActiveProviderId[],
    event: string,
    words: { readonly done: string; readonly failed: string; readonly needsCli?: boolean },
    run: (provider: ActiveProviderId) => Promise<unknown>,
    alreadyDone: (provider: ActiveProviderId) => boolean = () => false,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    const done: ActiveProviderId[] = []
    const failed: ActiveProviderId[] = []
    const recovery: string[] = []
    let reason = words.failed
    for (const provider of providers) {
      const unavailable = await checkBeforeWrite(provider, words.needsCli === true)
      if (unavailable) {
        reason = unavailable
        failed.push(provider)
        continue
      }
      if (alreadyDone(provider)) {
        done.push(provider)
        continue
      }
      try {
        await run(provider)
        done.push(provider)
      } catch (error) {
        runtimeLog.exception('main', event, error, { provider })
        reason = describeSkillFailure(error, words.failed)
        if (Object.values(skillRemovalMessages).some((message) => message === reason)) {
          recovery.push(`${skillToolNames[provider]} 的${reason}`)
        }
        failed.push(provider)
      }
    }
    // 一份没能完整还原时不能用通用的“请稍后再试”盖住恢复指引。
    if (recovery.length) {
      const completed = done.length ? `${done.map((provider) => skillToolNames[provider]).join('、')} 已完成。` : ''
      return { ok: false, message: completed + recovery.join('') }
    }
    return summarizeToolResults(done, failed, { done: words.done, failed: reason })
  }

  async function addConnection(provider: ActiveProviderId, name: string, mcp: ProviderMcpInstallConfiguration): Promise<void> {
    // Codex 的连接直接写它自己的配置，只装了桌面端也能加。
    if (provider === 'codex') await services.codex.addMcpServer({ name, ...mcp })
    else await services.providers.applyMutation({ provider, kind: 'mcp', action: 'install', id: name, scope: 'user', mcp })
  }

  /**
   * 上次只连上了一部分工具时，窗口留着让客户再点一次。已经连好的要跳过，不然会撞上自己刚写的那一份，永远说没连上。
   * 地址也要一样，而且还在：中间移除了的要重新加上。读不到的当作还在，再写一次也只会撞名。
   */
  function isConnected(provider: ActiveProviderId, name: string, url: string): boolean {
    if (written.get(`${provider}:${name}`) !== url) return false
    const read = readings[provider]
    if (read === undefined || read === 'failed' || !read.snapshot.capabilities.mcp.list) return true
    return read.snapshot.items.some((item) => item.kind === 'mcp' && item.id === name && item.scope !== 'project' && item.scope !== 'local')
  }

  async function removeCopy({ provider, item, nativeSkillPath, projectRoot }: InstalledCopy): Promise<void> {
    if (provider === 'codex' && item.kind === 'skill') {
      if (!nativeSkillPath) throw new Error('技能的位置已经变了')
      await services.codex.uninstallSkill(nativeSkillPath)
      return
    }
    if (provider === 'codex' && item.kind === 'mcp') {
      await services.codex.removeMcpServer(item.id)
      return
    }
    await services.providers.applyMutation({ provider, kind: item.kind, action: 'uninstall', id: item.id, ...copyPlace(item.scope, projectRoot) })
  }

  async function toggleCopy({ provider, item, nativeSkillPath, projectRoot }: InstalledCopy, enabled: boolean): Promise<void> {
    if (provider === 'codex' && item.kind === 'skill') {
      if (!nativeSkillPath) throw new Error('技能的位置已经变了')
      await services.codex.setSkillEnabled(nativeSkillPath, enabled)
      return
    }
    if (provider === 'codex' && item.kind === 'plugin') {
      await services.codex.setPluginEnabled(item.id, enabled)
      return
    }
    await services.providers.applyMutation({ provider, kind: item.kind, action: enabled ? 'enable' : 'disable', id: item.id, ...copyPlace(item.scope, projectRoot) })
  }

  /** 编号要都属于这一条、而且真的能这样做；界面手里那份可能已经旧了。 */
  function findCopies(itemId: string, installIds: readonly string[], allowed: 'canToggle' | 'canRemove'): InstalledCopy[] | null {
    const item = table.items.find(({ id }) => id === itemId)
    const copies = installIds.map((installId) => (
      item?.installs.some((install) => install.id === installId && install[allowed]) ? table.copies.get(installId) : undefined
    ))
    if (!copies.every((copy) => copy !== undefined)) return null
    // 重新读取还没完成时，界面可能拿着卸载前的编号。
    return copies.every(({ provider }) => tools.providers.includes(provider)) ? copies : null
  }

  /** 项目里的那份是在另一个文件夹里列出来的：不动它，重读一遍。排着队的时候才换的，由工具服务核对。 */
  function refuseOtherProject(copies: readonly InstalledCopy[]): UiResult<never, SkillsErrorCode> | null {
    if (copies.every(({ projectRoot }) => projectRoot === undefined || projectRoot === services.providers.getRepositoryRoot())) return null
    startReading(false)
    return failure('NOT_FOUND', projectChanged)
  }

  function findIdle(itemId: string): UiResult<never, SkillsErrorCode> | null {
    if (!table.items.some(({ id }) => id === itemId)) return failure('NOT_FOUND', '列表已经变了，请重新读取')
    return busy.has(itemId) ? failure('BUSY', '这一项还在处理，请稍等') : null
  }

  return {
    service: {
      async getOverview() {
        // 客户可能刚在别处装了工具，隔一会儿再打开这一页时在后台重读一遍，屏幕上先留着原来的。
        if (!ready || now() - readAt > staleAfterMs || isAnotherProject()) startReading(ready)
        return { ok: true, data: overview() }
      },
      async listForChat({ providerId }) {
        if (providerId !== 'codex') return failure('NO_TOOL', '这个 AI 暂不支持使用技能')
        try {
          return { ok: true, data: { skills: listSkillsForChat(await services.codex.listSkills()) } }
        } catch (error) {
          runtimeLog.exception('main', 'skills.chat-list-failed', error)
          return failure('FAILED', '技能没有读到，请稍后重试', true)
        }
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
        const providers = providersByName(item.addsTo).filter((provider) => tools.providers.includes(provider))
        const compatible = curated.plan.type === 'plugin' ? tools.pluginProviders : tools.providers
        if (!providers.length && curated.providers.some((provider) => compatible.includes(provider) && readings[provider] === 'failed')) {
          return failure('FAILED', '暂时读不到工具配置，请重新读取后再试', true)
        }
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
          directory = await resolveGrantedFolder(directory, dependencies.homeDirectory())
          if (directory === null) return failure('FAILED', '请选一个具体的文件夹，不要选整个磁盘或整个用户文件夹')
          if (busy.has(itemId)) return failure('BUSY', '这一项还在处理，请稍等')
        }
        const { plan } = curated
        const usage = plan.type === 'plugin' ? '请单独打开工具使用，首页对话不加载此插件'
          : providers.includes('claude') ? 'Claude Code 的首页对话不接入此服务，请单独打开工具使用' : ''
        report(schedule(itemId, providers, () => forEachTool(providers, 'skills.add-failed', {
          done: [`已添加“${curated.name}”`, curated.requiresAccount && '第一次使用时要在工具里登录', usage].filter(Boolean).join('。'),
          failed: `“${curated.name}”没有添加成功，请检查网络后再试`,
          needsCli: plan.type === 'plugin',
        }, (provider) => (plan.type === 'plugin'
          ? services.providers.applyMutation({ provider, kind: 'plugin', action: 'install', source: plan.source })
          : addConnection(provider, curated.id, buildCuratedMcp(plan.mcp, directory))))))
        return { ok: true, data: { started: true } }
      },
      async setEnabled({ itemId, installIds, enabled }) {
        const refused = findIdle(itemId)
        if (refused) return refused
        const copies = findCopies(itemId, installIds, 'canToggle')
        if (!copies) return failure('NOT_FOUND', '列表已经变了，请重新读取')
        const elsewhere = refuseOtherProject(copies)
        if (elsewhere) return elsewhere
        const item = table.items.find(({ id }) => id === itemId)
        const name = item?.name ?? ''
        const providers = [...new Set(copies.map(({ provider }) => provider))]
        const remaining = new Set(item?.installs.filter((install) =>
          install.enabled && !installIds.includes(install.id) && table.copies.has(install.id),
        ).map((install) => install.toolName))
        const stopped = remaining.size
          ? `${providers.map((provider) => skillToolNames[provider]).join('、')} 已停用所选的“${name}”，${[...remaining].join('、')} 仍在启用`
          : `已停用“${name}”`
        report(schedule(itemId, providers, () => eachCopy(copies, 'skills.toggle-failed', {
          done: `${enabled ? `已启用“${name}”` : stopped}，重新打开工具后生效`,
          failed: `“${name}”没有改成，请稍后再试`,
        }, (copy) => toggleCopy(copy, enabled))))
        return { ok: true, data: { started: true } }
      },
      async removeItem({ itemId, installIds }) {
        const refused = findIdle(itemId)
        if (refused) return refused
        const copies = findCopies(itemId, installIds, 'canRemove')
        if (!copies) return failure('NOT_FOUND', '列表已经变了，请重新读取')
        const elsewhere = refuseOtherProject(copies)
        if (elsewhere) return elsewhere
        const name = table.items.find(({ id }) => id === itemId)?.name ?? ''
        report(schedule(itemId, [...new Set(copies.map(({ provider }) => provider))], () => eachCopy(copies, 'skills.remove-failed', {
          done: `已移除“${name}”`,
          failed: `“${name}”没有移除成功，请稍后再试`,
        }, removeCopy)))
        return { ok: true, data: { started: true } }
      },
      async importSkill({ from }) {
        if (choosing) return failure('BUSY', '请先在打开的窗口里选好')
        if (busy.has(importKey)) return failure('BUSY', '正在导入技能，请稍等')
        const targets = tools.providers
        if (targets.length === 0) return failure('NO_TOOL', '请先安装 Claude Code、Codex 或 Grok')
        let chosen: string | null = null
        choosing = true
        busy.add(importKey)
        try {
          emit({ type: 'changed', overview: overview() })
          chosen = from === 'folder' ? await dependencies.chooseFolder('选择技能文件夹') : await dependencies.chooseArchive()
          if (disposed) chosen = null
        } finally {
          choosing = false
          // 选好了由 schedule 在导入、清理和重读都结束后释放。取消或选择框出错不会进队列。
          if (chosen === null) {
            busy.delete(importKey)
            emit({ type: 'changed', overview: overview() })
          }
        }
        if (chosen === null) return { ok: true, data: { started: false } }
        const source = chosen
        report(schedule(importKey, targets, async () => {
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
              : services.providers.applyMutation({ provider, kind: 'skill', action: 'install', source: directory, scope: 'user' })))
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
        }, async (provider) => {
          await addConnection(provider, name, { type: 'http', url })
          written.set(`${provider}:${name}`, url)
        }, (provider) => isConnected(provider, name, url)))
        return result.ok ? { ok: true, data: { connected: true } } : failure('FAILED', result.message)
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    activeWork: () => [{ label: '技能插件', count: working, mayCost: false, keepsRunning: working }],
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

function copyPlace(scope: InstalledCopy['item']['scope'], projectRoot: string | null | undefined): Pick<ProviderExtensionMutation, 'scope' | 'expectedRepositoryRoot'> {
  // 项目里那一份不带着它自己的范围回去，工具会按默认去改同名的全局那份；不带着文件夹，会改到另一个项目里同名的那份。
  return {
    ...(scope === 'user' || scope === 'project' || scope === 'local' || scope === 'workspace' ? { scope } : {}),
    ...(projectRoot === undefined ? {} : { expectedRepositoryRoot: projectRoot }),
  }
}
