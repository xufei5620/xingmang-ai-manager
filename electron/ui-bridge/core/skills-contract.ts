// 不要改这里。这一份抄自 xingmang/core/skills-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/** 界面上叫插件和技能。插件连上别的软件，技能教会工具一种活。 */
export type SkillItemKind = 'plugin' | 'skill'
export type SkillItemCategory = 'office' | 'development' | 'commerce' | 'content' | 'design' | 'life'

/** 装在某一个工具里的那一份。 */
export interface SkillItemInstall {
  /** 只在界面和主程序之间用的编号，不是本地路径。 */
  readonly id: string
  readonly toolName: string
  readonly enabled: boolean
  readonly canToggle: boolean
  readonly canRemove: boolean
  readonly note?: string
}

export interface SkillItem {
  readonly id: string
  readonly kind: SkillItemKind
  readonly name: string
  readonly summary: string
  /** 推荐清单里的编号，界面按它配图标；客户自己装的是 null。 */
  readonly catalogId: string | null
  readonly category?: SkillItemCategory
  readonly publisher?: string
  readonly abilities: readonly string[]
  /** 添加之前要让客户看到的话。 */
  readonly caution?: string
  /** 添加时会请客户选一个文件夹。 */
  readonly needsFolder: boolean
  /** 现在能加进哪几个工具（工具名）。 */
  readonly addsTo: readonly string[]
  readonly installs: readonly SkillItemInstall[]
  readonly busy: boolean
}

export interface SkillsOverview {
  /** 第一次还没读完时是 false，那时 items 是空的，不等于没装。 */
  readonly ready: boolean
  /** 已经有列表，正在重读。其他操作也会推送列表，不能把它们当作重读完成。 */
  readonly refreshing?: boolean
  readonly items: readonly SkillItem[]
  /** 哪几样没读出来，一句一样。 */
  readonly problems: readonly string[]
  /** 这台电脑上有没有能用它们的工具；没有时导入和连接都做不了。 */
  readonly hasTools: boolean
  /** 从打开选择框到导入后重读完列表，文件夹和压缩包共用。 */
  readonly importing?: boolean
}

/** 对话里能选的一个技能。名字和说明是写技能的人写的，当普通文字显示。 */
export interface SkillForChat {
  /** 随消息一起发的就是它，见 ChatSendMessageInput.skillIds。 */
  readonly id: string
  readonly name: string
  /** 没写说明的是空的。 */
  readonly summary: string
}

export type SkillsErrorCode = 'NOT_FOUND' | 'BUSY' | 'NO_TOOL' | 'FAILED'

export type SkillsDomainEvent =
  | { readonly type: 'changed'; readonly overview: SkillsOverview }
  /** 后台那件事做完了。message 直接给客户看。 */
  | { readonly type: 'finished'; readonly ok: boolean; readonly message: string }

export interface SkillsDomainService {
  /** 马上回手上有的；第一次会顺便去读，读完走 changed。 */
  getOverview(): Promise<UiResult<SkillsOverview, SkillsErrorCode>>
  /** 客户自己装的、开着的技能里，这个 AI 在对话里用得了的。每次都现读一遍。 */
  listForChat(input: { readonly providerId: string }): Promise<UiResult<{ readonly skills: readonly SkillForChat[] }, SkillsErrorCode>>
  /** 重新去读三个工具里装了什么，读完走 changed。 */
  refresh(): Promise<UiResult<{ readonly started: true }, SkillsErrorCode>>
  /** 登记好就回，做完走 finished。started 为 false 表示客户没选文件夹。 */
  addItem(input: { readonly itemId: string }): Promise<UiResult<{ readonly started: boolean }, SkillsErrorCode>>
  setEnabled(input: { readonly itemId: string; readonly installIds: readonly string[]; readonly enabled: boolean }): Promise<UiResult<{ readonly started: true }, SkillsErrorCode>>
  removeItem(input: { readonly itemId: string; readonly installIds: readonly string[] }): Promise<UiResult<{ readonly started: true }, SkillsErrorCode>>
  /** 客户在系统的选择框里挑技能文件夹或 zip 压缩包，装进这台电脑上的各个工具。 */
  importSkill(input: { readonly from: 'folder' | 'archive' }): Promise<UiResult<{ readonly started: boolean }, SkillsErrorCode>>
  /** 填名字和地址连一个外部服务，等它写好才回，失败的原因要留在弹窗里。 */
  connectServer(input: { readonly name: string; readonly url: string }): Promise<UiResult<{ readonly connected: true }, SkillsErrorCode>>
  subscribe(listener: (event: SkillsDomainEvent) => void): UiUnsubscribe
}
