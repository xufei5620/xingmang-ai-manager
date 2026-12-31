import type { ExtensionBundle, ExtensionInstall, ExtensionItem, ExtensionsState, PluginCategoryId, PluginsTab, ServerConnection } from './types'

// 首页会话和单独打开的工具读取的设置不同。这里只说明入口，不承诺某个服务已能连接。
export const homeServerUse = '首页的 Claude Code 不使用这里的外部服务（MCP），Codex 按自身设置连接。'
export const homePluginUse = '首页对话不加载这里的插件，请单独打开相应工具使用。' + homeServerUse
export const homeSkillUse = '首页对话中，只有 Codex 支持通过“使用技能”选择已启用的个人技能。'

export const pluginCategories: ReadonlyArray<{ id: PluginCategoryId; label: string; title: string }> = [
  { id: 'office', label: '办公', title: '办公协作' },
  { id: 'development', label: '开发', title: '开发工具' },
  { id: 'commerce', label: '电商', title: '电商经营' },
  { id: 'content', label: '内容', title: '内容创作' },
  { id: 'design', label: '设计', title: '设计' },
  { id: 'life', label: '生活', title: '生活服务' },
]

/** “全部”里每一类先放几个，点标题看全。 */
export const categoryPreviewCount = 6

const tabLabels: Readonly<Record<PluginsTab, string>> = { plugins: '插件', skills: '技能', mine: '我的' }

export function listedItems(items: ReadonlyArray<ExtensionItem>, kind: ExtensionItem['kind']): ReadonlyArray<ExtensionItem> {
  return items.filter((item) => item.listed && item.kind === kind)
}

/** 没有推荐内容的那一页不出现，不留一页空的让客户点进去。“我的”一直在。 */
export function visibleTabs(state: ExtensionsState): ReadonlyArray<{ value: PluginsTab; label: string }> {
  const items = state.status === 'ready' ? state.items : []
  const tabs: PluginsTab[] = [
    ...(listedItems(items, 'plugin').length > 0 ? ['plugins' as const] : []),
    ...(listedItems(items, 'skill').length > 0 ? ['skills' as const] : []),
    'mine',
  ]
  return tabs.map((value) => ({ value, label: tabLabels[value] }))
}

/** 有内容的分类才给按钮。 */
export function filledCategories(items: ReadonlyArray<ExtensionItem>): typeof pluginCategories {
  const plugins = listedItems(items, 'plugin')
  return pluginCategories.filter(({ id }) => plugins.some(({ category }) => category === id))
}

export function addedItems(items: ReadonlyArray<ExtensionItem>, kind: ExtensionItem['kind']): ReadonlyArray<ExtensionItem> {
  return items.filter((item) => item.kind === kind && item.installs.length > 0)
}

/** 几个词都要对上。工具名也能搜，客户会搜“Codex”看装了什么。 */
export function searchItems(items: ReadonlyArray<ExtensionItem>, query: string): ReadonlyArray<ExtensionItem> {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return items.filter((item) => {
    const text = [item.name, item.summary, item.publisher, ...item.installs.map(({ toolName }) => toolName)].join(' ').toLocaleLowerCase()
    return words.every((word) => text.includes(word))
  })
}

/** 只算这个开关能控制的那几份，其余的另外写明。 */
export function combinedSwitch(item: ExtensionItem): boolean | null {
  if (!item.installs.some(({ canToggle }) => canToggle)) return null
  return item.installs.some(({ canToggle, enabled }) => canToggle && enabled)
}

/** 只剩连接记录时 enabled 是上次保存的设置，不表示工具还在运行。 */
export function installStatus(install: ExtensionInstall): string {
  if (install.note === '未安装') return '未安装'
  if (!install.enabled) return '已停用'
  if (install.canToggle) return '已启用'
  return install.canRemove ? '已启用，停用需移除' : '已启用，无法在这里停用'
}

/** 同一项有的工具能停用、有的只能移除时，要说清楚开关管的是哪几家。 */
export function switchScope({ installs }: ExtensionItem): string {
  if (installs.every(({ canToggle }) => canToggle)) return ''
  return [...new Set(installs.filter(({ canToggle }) => canToggle).map(({ toolName }) => toolName))].join('、')
}

export function fixedInstallNotice(item: ExtensionItem): string {
  const fixed = item.installs.filter(({ canToggle, enabled, note }) => !canToggle && enabled && note !== '未安装')
  if (!fixed.some(({ canRemove }) => canRemove) && combinedSwitch(item) === null) return ''
  const notices = fixed.map(({ toolName, canRemove }) => `${toolName} 仍在启用，${canRemove ? '停用需移除' : '不受开关控制'}`)
  return [...new Set(notices)].join('。')
}

export function installsToToggle(item: ExtensionItem, enabled: boolean): ReadonlyArray<string> {
  return item.installs.filter((install) => install.canToggle && install.enabled !== enabled).map(({ id }) => id)
}

export function removableInstalls(item: ExtensionItem): ReadonlyArray<string> {
  return item.installs.filter(({ canRemove }) => canRemove).map(({ id }) => id)
}

/** 已经加进几个工具、还差几个的（有的没装成，或者后来又装了一个工具），写明这一下是加到哪里。 */
export function addLabel({ installs, addsTo, busy, needsFolder }: Pick<ExtensionItem, 'installs' | 'addsTo' | 'busy' | 'needsFolder'>): string {
  if (installs.length > 0) return `添加到 ${addsTo.join('、')}`
  if (busy) return '正在添加'
  return needsFolder ? '选择文件夹并添加' : '添加'
}

/** 添加之前要客户先看一眼的是什么。回 null 才能直接添加，单个加和成套加都照这一条。 */
export function reasonToLook({ addsTo, caution, needsFolder }: Pick<ExtensionItem, 'addsTo' | 'caution' | 'needsFolder'>, incomplete = false): string | null {
  if (addsTo.length === 0) return incomplete ? '暂时没有可添加的工具，请重新读取或检查工具' : '请先安装能使用它的工具'
  if (caution) return caution
  return needsFolder ? '添加时需要选择文件夹' : null
}

export interface BundlePlan {
  /** 不用看什么，可以直接加的。 */
  ready: ReadonlyArray<string>
  /** 要客户看过再一个个加的。 */
  toLook: ReadonlyArray<{ item: ExtensionItem; reason: string }>
}

/** 成套添加：已经有的不动，要先看的留给客户自己加。 */
export function planBundle(bundle: Pick<ExtensionBundle, 'itemIds'>, items: ReadonlyArray<ExtensionItem>, incomplete = false): BundlePlan {
  const missing = items.filter(({ id, installs, busy }) => bundle.itemIds.includes(id) && installs.length === 0 && !busy)
  return {
    ready: missing.filter((item) => reasonToLook(item, incomplete) === null).map(({ id }) => id),
    toLook: missing.flatMap((item) => {
      const reason = reasonToLook(item, incomplete)
      return reason === null ? [] : [{ item, reason }]
    }),
  }
}

/** 名字会写进工具自己的配置，工具只认这几种字符。返回一句话就是不对，返回对象就是能发出去的。 */
export function readServerConnection(name: string, url: string): ServerConnection | { field: 'name' | 'url'; message: string } {
  const trimmedName = name.trim()
  if (!trimmedName) return { field: 'name', message: '请填写名称' }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmedName)) return { field: 'name', message: '名称只能用英文字母、数字、- 和 _，并以字母或数字开头' }
  const trimmedUrl = url.trim()
  if (!trimmedUrl) return { field: 'url', message: '请填写服务地址' }
  if (!URL.canParse(trimmedUrl)) return { field: 'url', message: '服务地址不完整，应以 https:// 开头' }
  const parsed = new URL(trimmedUrl)
  if (parsed.protocol !== 'https:') return { field: 'url', message: '服务地址应以 https:// 开头' }
  if (parsed.username || parsed.password) return { field: 'url', message: '服务地址里不要包含账号和密码' }
  return { name: trimmedName, url: trimmedUrl }
}
