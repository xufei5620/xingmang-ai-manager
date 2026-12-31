import { createHash } from 'node:crypto'
import { activeProviderIds, type ActiveProviderId } from '../../catalog'
import type { McpServerDto, SkillDto } from '../../codex-extensions'
import type { CuratedCatalogItem } from '../../curated-extension-catalog'
import type { ProviderExtensionItem, ProviderExtensionKind, ProviderExtensionsSnapshot } from '../../provider-extensions'
import type { SkillItem, SkillItemCategory, SkillItemInstall } from '../../ui-bridge/core/skills-contract'

// 三个工具各自的列表怎么合成客户看到的一张表。只有纯函数，读和装在 skills.ts。

export const skillToolNames: Readonly<Record<ActiveProviderId, string>> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok' }

/** 这台电脑上有哪几个工具。只装了 Codex 桌面端时能管连接和技能，管不了插件（那要命令行）。 */
export interface InstalledTools {
  readonly providers: readonly ActiveProviderId[]
  readonly pluginProviders: readonly ActiveProviderId[]
}

export interface ToolExtensions {
  readonly snapshot: ProviderExtensionsSnapshot
  /** 只有 Codex 有：能不能开关、能不能移除，要看它自己这份列表。 */
  readonly nativeSkills?: readonly SkillDto[]
  /** 列这一遍时的工作文件夹。项目里的那几份只属于它，换了文件夹就不能再照着这份表去动。 */
  readonly projectRoot?: string | null
}

export type ToolReadings = Partial<Record<ActiveProviderId, ToolExtensions | 'failed'>>

export type SavedCodexConnection = Pick<McpServerDto, 'name' | 'enabled'>

export interface InstalledCopy {
  readonly provider: ActiveProviderId
  readonly item: ProviderExtensionItem
  /** Codex 技能开关和移除认的是这个位置。只留在主进程里。 */
  readonly nativeSkillPath?: string
  /** 只有项目里的那几份有：是在哪个工作文件夹里列出来的。 */
  readonly projectRoot?: string | null
}

export interface SkillsTable {
  readonly items: readonly SkillItem[]
  readonly problems: readonly string[]
  /** 界面交回来的编号，对回是哪个工具里的哪一份。 */
  readonly copies: ReadonlyMap<string, InstalledCopy>
  readonly curated: ReadonlyMap<string, CuratedCatalogItem>
}

/** 官方目录里的分类和界面不是一套，按编号配；没写到的不分类，照样显示在“全部”里。 */
const curatedCategories: Readonly<Record<string, SkillItemCategory>> = {
  files: 'office',
  browser: 'office',
  memory: 'office',
  'sequential-thinking': 'office',
  github: 'development',
  'code-review': 'development',
  'commit-commands': 'development',
  'feature-dev': 'development',
  'claude-md-management': 'development',
  'frontend-design': 'design',
}

const kindNames: Readonly<Record<ProviderExtensionKind, string>> = { mcp: '外部服务（MCP）', plugin: '插件', skill: '技能' }
const ownServiceSummary = `您自己添加的${kindNames.mcp}`
// 技能的说明最长一千来字，照全给；只拦不守规矩的超长内容。
const maximumSummary = 2000

function toSummary(description: string): string {
  const text = description.trim()
  return text.length > maximumSummary ? `${text.slice(0, maximumSummary - 1)}…` : text
}

function digest(...parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24)
}

function pathKey(value: string): string {
  const normalized = value.replaceAll('\\', '/')
  return /^[A-Za-z]:/.test(normalized) ? normalized.toLocaleLowerCase() : normalized
}

function isProjectCopy({ scope }: ProviderExtensionItem): boolean {
  return scope === 'project' || scope === 'local' || scope === 'workspace'
}

interface Draft {
  readonly key: string
  readonly kind: ProviderExtensionKind
  readonly name: string
  summary: string
  readonly curated: CuratedCatalogItem | null
  readonly copies: InstalledCopy[]
  savedCodexEnabled?: boolean
}

// 首页的 Claude Code 不读客户自己的设置，首页的 Codex 不带插件。装上了却在首页用不到，得在这里说清楚。
function describeWhereUsed(provider: ActiveProviderId, kind: ProviderExtensionKind): string | undefined {
  return provider === 'claude' || (provider === 'codex' && kind === 'plugin') ? '首页对话里用不到，打开原版时能用' : undefined
}

function toInstall(copy: InstalledCopy, nativeSkill: SkillDto | undefined): SkillItemInstall {
  const { provider, item } = copy
  const toolName = skillToolNames[provider]
  // 两个项目里同名的两份编号也不同：界面手里还是上一个项目的编号时，点不到这个项目的。
  const base = { id: digest('copy', provider, item.kind, item.scope ?? '', item.id, copy.projectRoot ?? ''), toolName }
  if (provider === 'codex' && item.kind === 'skill') {
    // 读完以后被删掉、挪走的，列着给客户看，但哪个按钮都不给：说不准会动到哪一份。
    if (!nativeSkill) return { ...base, enabled: item.enabled, canToggle: false, canRemove: false }
    const own = nativeSkill.managed && nativeSkill.scope !== 'system'
    return {
      ...base, enabled: nativeSkill.enabled, canToggle: own, canRemove: own,
      ...(own ? nativeSkill.scope === 'repo' ? { note: '仅在当前项目中使用' } : {} : { note: `随 ${toolName} 更新` }),
    }
  }
  const builtin = item.scope === 'builtin'
  const canRemove = !builtin && item.operations.uninstall
  const canToggle = !builtin && (provider === 'codex' && item.kind === 'plugin' ? true : item.operations[item.enabled ? 'disable' : 'enable'])
  const note = builtin ? `随 ${toolName} 更新`
    : isProjectCopy(item) ? '仅在当前项目中使用'
      : item.kind === 'mcp' && !canRemove ? '由其他插件带来'
        : item.kind === 'skill' && !canRemove ? '请在它所在的工具中移除' : undefined
  const notes = [note, describeWhereUsed(provider, item.kind)].filter((text) => text !== undefined)
  return { ...base, enabled: item.enabled, canToggle, canRemove, ...(notes.length ? { note: notes.join('；') } : {}) }
}

export function describeIncompleteList(provider: ActiveProviderId, kind: ProviderExtensionKind): string {
  return `${skillToolNames[provider]} 的${kindNames[kind]}没有读全`
}

function readProblems(readings: ToolReadings, tools: InstalledTools): string[] {
  return tools.providers.flatMap((provider) => {
    const reading = readings[provider]
    if (reading === undefined) return []
    if (reading === 'failed') return [`${skillToolNames[provider]} 里装了什么暂时读不到`]
    const { capabilities } = reading.snapshot
    return (['plugin', 'mcp', 'skill'] as const)
      // 没有命令行时插件本来就读不到，不算出错。
      .filter((kind) => !(kind === 'plugin' && !tools.pluginProviders.includes(provider)))
      .filter((kind) => !capabilities[kind].list || (capabilities[kind].unreadScopes?.length ?? 0) > 0)
      .map((kind) => describeIncompleteList(provider, kind))
  })
}

/**
 * 推荐清单在前（按清单次序），客户自己装的在后。三个工具里同一个连接名、同一个插件、同名的技能合成一条。
 * 官方市场里列着、没核实过也没装的不放进来。连接地址和文件位置都不往外给。
 */
export function buildSkillsTable(
  readings: ToolReadings,
  catalog: readonly CuratedCatalogItem[],
  tools: InstalledTools,
  busy: ReadonlySet<string> = new Set(),
  savedCodexConnections: readonly SavedCodexConnection[] = [],
): SkillsTable {
  const drafts = new Map<string, Draft>()
  for (const curated of catalog) {
    const target = curated.plan.type === 'plugin' ? curated.plan.source : curated.id
    drafts.set(`${curated.kind}:${target}`, { key: `${curated.kind}:${target}`, kind: curated.kind, name: curated.name, summary: curated.summary, curated, copies: [] })
  }
  const nativeSkills = new Map<string, SkillDto>()
  for (const provider of activeProviderIds) {
    if (!tools.providers.includes(provider)) continue
    const reading = readings[provider]
    if (!reading || reading === 'failed') continue
    for (const skill of reading.nativeSkills ?? []) nativeSkills.set(pathKey(skill.path), skill)
    for (const item of reading.snapshot.items) {
      if (!item.installed) continue
      const nativeSkill = provider === 'codex' && item.kind === 'skill' ? nativeSkills.get(pathKey(item.id)) : undefined
      const builtin = item.scope === 'builtin' || (nativeSkill !== undefined && (!nativeSkill.managed || nativeSkill.scope === 'system'))
      // 工具自带的和客户自己装的同名时分开放，免得一个开关管两样。
      const identity = item.kind === 'skill' ? `${builtin ? `builtin:${provider}:` : ''}${item.name}` : item.id
      const key = `${item.kind}:${identity}`
      const draft = drafts.get(key) ?? {
        key, kind: item.kind, name: item.name, curated: null, copies: [],
        summary: item.kind === 'mcp' ? ownServiceSummary : toSummary(item.description),
      }
      drafts.set(key, draft)
      if (!draft.summary && item.kind !== 'mcp') draft.summary = toSummary(item.description)
      draft.copies.push({
        provider,
        item,
        ...(nativeSkill ? { nativeSkillPath: nativeSkill.path } : {}),
        ...(isProjectCopy(item) ? { projectRoot: reading.projectRoot ?? null } : {}),
      })
    }
  }
  // 客户卸掉 Codex 后，自己的连接仍能看。它和其他工具里的同名连接共用一张卡片。
  for (const { name, enabled } of savedCodexConnections) {
    const key = `mcp:${name}`
    const draft: Draft = drafts.get(key) ?? { key, kind: 'mcp', name, summary: ownServiceSummary, curated: null, copies: [] }
    draft.savedCodexEnabled = enabled
    drafts.set(key, draft)
  }
  const copies = new Map<string, InstalledCopy>()
  const curatedById = new Map<string, CuratedCatalogItem>()
  const items = [...drafts.values()].map((draft): SkillItem => {
    const id = `${draft.kind}:${digest('item', draft.key)}`
    const installs = draft.copies.map((copy) => {
      const install = toInstall(copy, copy.nativeSkillPath === undefined ? undefined : nativeSkills.get(pathKey(copy.nativeSkillPath)))
      copies.set(install.id, copy)
      return install
    })
    // 只读的编号不进可操作的 copies 表，重新装好以后也不能拿它去改配置。
    if (draft.savedCodexEnabled !== undefined) {
      installs.push({
        id: digest('saved-codex', draft.key), toolName: skillToolNames.codex,
        enabled: draft.savedCodexEnabled, canToggle: false, canRemove: false, note: '未安装',
      })
    }
    const { curated } = draft
    if (curated) curatedById.set(id, curated)
    const ready = draft.kind === 'plugin' ? tools.pluginProviders : tools.providers
    return {
      id,
      kind: draft.kind === 'skill' ? 'skill' : 'plugin',
      name: draft.name,
      summary: draft.summary || (draft.kind === 'skill' ? '没有写说明的技能' : '没有写说明的插件'),
      catalogId: curated?.id ?? null,
      ...(curated && curatedCategories[curated.id] ? { category: curatedCategories[curated.id] } : {}),
      ...(curated ? { publisher: curated.publisher, caution: curated.riskNote } : {}),
      abilities: curated?.plan.type === 'plugin' && curated.note ? [curated.note] : [],
      needsFolder: curated?.needsFolder ?? false,
      // 读不出来的工具先不往里加：可能已经有一份了。
      addsTo: curated ? curated.providers
        .filter((provider) => ready.includes(provider) && readings[provider] !== undefined && readings[provider] !== 'failed')
        .filter((provider) => !draft.copies.some((copy) => copy.provider === provider))
        .map((provider) => skillToolNames[provider]) : [],
      installs,
      busy: busy.has(id),
    }
  })
  return { items, problems: readProblems(readings, tools), copies, curated: curatedById }
}

/** 界面看到的是工具名，装的时候换回来。 */
export function providersByName(names: readonly string[]): ActiveProviderId[] {
  return activeProviderIds.filter((provider) => names.includes(skillToolNames[provider]))
}

/** 装完那句话：全成、成了一部分、都没成。 */
export function summarizeToolResults(
  done: readonly ActiveProviderId[],
  failed: readonly ActiveProviderId[],
  words: { readonly done: string; readonly failed: string },
): { readonly ok: boolean; readonly message: string } {
  const names = (providers: readonly ActiveProviderId[]) => providers.map((provider) => skillToolNames[provider]).join('、')
  if (failed.length === 0) return { ok: true, message: words.done }
  if (done.length === 0) return { ok: false, message: words.failed }
  return { ok: false, message: `${names(done)} 已完成，${names(failed)} 没有成功，请稍后再试` }
}
