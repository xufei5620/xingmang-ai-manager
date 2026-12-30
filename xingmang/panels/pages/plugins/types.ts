import type { IconName } from '../../ui/Icon'

export type ExtensionKind = 'plugin' | 'skill'
export type PluginCategoryId = 'office' | 'development' | 'commerce' | 'content' | 'design' | 'life'

export type ExtensionArt =
  /** `framed`：标志本身没有底，放在一块白底方片里；自己带底的铺满。 */
  | { kind: 'logo'; url: string; framed: boolean }
  | { kind: 'icon'; icon: IconName; color: string; background: string }

/** 装在哪个工具里的那一份。同一个插件装进了两个工具就是两份，各开各的。 */
export interface ExtensionInstall {
  /** 由传数据的那一层给，界面只原样带回去。 */
  id: string
  toolName: string
  enabled: boolean
  canToggle: boolean
  canRemove: boolean
  /** 例如“仅在当前项目中使用”“随 Codex 更新”。 */
  note?: string
}

export interface ExtensionItem {
  id: string
  kind: ExtensionKind
  name: string
  summary: string
  art: ExtensionArt
  /** 放进“插件”“技能”这两页里推荐的。客户自己装的只出现在“我的”。 */
  listed: boolean
  category?: PluginCategoryId
  publisher?: string
  abilities: ReadonlyArray<string>
  examples: ReadonlyArray<string>
  /** 添加之前要让客户看到的话，例如会改哪些文件、要不要登录。有它时“添加”先打开详情。 */
  caution?: string
  /** 添加时要客户选一个文件夹。 */
  needsFolder?: boolean
  /** 现在能加进哪几个工具。空的就是这台电脑上还没有用得上它的工具。 */
  addsTo: ReadonlyArray<string>
  installs: ReadonlyArray<ExtensionInstall>
  /** 正在添加、开关或移除。 */
  busy?: boolean
}

export interface ExtensionBundle {
  id: string
  title: string
  imageUrl: string
  itemIds: ReadonlyArray<string>
}

export type ExtensionsState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | {
    status: 'ready'
    refreshing?: boolean
    items: ReadonlyArray<ExtensionItem>
    bundles: ReadonlyArray<ExtensionBundle>
    /** 有几样没读出来。照实说，不当成没有装。 */
    problems: ReadonlyArray<string>
  }

export type PluginsTab = 'plugins' | 'skills' | 'mine'

export interface ServerConnection {
  name: string
  url: string
}
