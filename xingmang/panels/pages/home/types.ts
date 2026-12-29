import type { IconName } from '../../ui/Icon'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

export interface ComposerModel {
  id: string
  name: string
  description?: string
  /** 单位是千。工具没报出来就是 undefined，界面不写数。 */
  contextThousands?: number
  acceptsImages: boolean
  /** 原来选的模型没有了，就换成标了这个的。都没标就让客户自己选。 */
  isDefault?: boolean
  /** 这个模型默认的思考强度。工具没报就不写，不拿列表里的第一档或最高档顶替。 */
  defaultEffortId?: string
}

export interface ComposerEffort {
  id: string
  name: string
  description: string
}

export interface ComposerPermission {
  id: string
  name: string
  description: string
  icon: IconName
  /** 不再询问的那一档，用醒目的颜色。 */
  risky?: boolean
}

export interface ComposerProvider {
  id: string
  name: string
  logo: ProviderLogoName
  models: ReadonlyArray<ComposerModel>
  /** 每个模型能用的思考强度，按模型 id 查。没有就不显示这一项。 */
  effortsByModel: Readonly<Record<string, ReadonlyArray<ComposerEffort>>>
  permissions: ReadonlyArray<ComposerPermission>
  /** 名字右边的状态，例如“未安装”“暂不可用”。 */
  stateLabel?: string
  unavailable?: boolean
  /** 没能读到模型清单。 */
  modelReadFailure?: string
  /** 已经读到，但这家工具当前没有可用模型。两种情况都可原地重读。 */
  modelRestriction?: string
  /** 只是还没装：选得了，选了在输入框底边给“安装”。 */
  installable?: boolean
  /** 模型菜单最下面的速度开关，只有 Codex 和 Claude Code 有。 */
  fastMode?: { label: string; style: 'segmented' | 'switch' }
  extraEffort?: { id: string; label: string }
  /** “+”菜单最下面的计划模式开关，只有 Codex 是单独一个开关。 */
  planModeLabel?: string
  /** 附了图片时要说明的一句，例如图片在官方软件里看不到。 */
  imageNotice?: string
  /** 能随消息使用技能，每条最多几个。不能用的不写。 */
  usesSkills?: { max: number }
}

/**
 * 会发出去的那一份选择。界面照着它显示，不自己换值：找不到的一律当作没选。
 * 换 AI、换模型、重新读到选项以后，由传数据的那一层用 `settleSelection` 定好再传进来。
 */
export interface ComposerSelection {
  modelId?: string
  /** 没选时按工具自己的默认设置发送。 */
  effortId?: string
  /** 没选时不能发送。权限不能悄悄调高：原来那一档没有了，只许退回 `ask`，没有 `ask` 就空着。 */
  permissionId?: string
  /** 要告诉客户的一句，例如原来的模型已下架、换成了哪个。 */
  notice?: string
  fast?: boolean
  extraEffort?: boolean
  planMode?: boolean
  /** 0 到 100，还没有回复时是 null。 */
  usedPercent: number | null
}

export interface ComposerAttachment {
  id: string
  name: string
  icon: IconName
  image?: boolean
}

export interface ComposerFolder {
  id: string
  name: string
}

export interface ComposerSkill {
  id: string
  name: string
  icon: IconName
  color: string
  background: string
  summary?: string
  /** 选好了、现在却用不了的原因，写在标签上。 */
  unavailable?: string
}

export type VoiceInputState =
  | { status: 'needs-download'; sizeLabel: string }
  | { status: 'downloading'; percent: number }
  | { status: 'no-permission' }
  | { status: 'ready' }
  | { status: 'listening'; elapsedSeconds: number }

export interface QuickStartItem {
  id: string
  title: string
  icon: IconName
  prompt: string
  coverUrl: string
  helpers: ReadonlyArray<{ name: string; logo: ProviderLogoName }>
}

export interface RecentWork {
  id: string
  title: string
  updatedLabel: string
  /** 画在 269×178 的格子里，换宽度时整块等比缩放。 */
  preview: 'orders' | 'ledger' | 'photos' | 'banner'
  background: string
}

export type HeroSceneId = 'origami-birds' | 'paper-planes' | 'cranes' | 'kites' | 'sunset' | 'balloons' | 'sunrise'
export type HeroTime = 'dawn' | 'day' | 'dusk' | 'night'
export type HeroWeather = 'clear' | 'rain' | 'snow'
export type HeroFestival = 'christmas' | 'new-year' | 'spring-festival' | 'mid-autumn'

export interface HeroScene {
  scene: HeroSceneId | 'custom'
  customUrl?: string
  time: HeroTime
  weather: HeroWeather
  festival?: HeroFestival
}

export interface HeroPreferences {
  /** auto 是每天换一张。 */
  choice: 'auto' | HeroSceneId | 'custom'
  followTime: boolean
  followWeather: boolean
  followFestivals: boolean
  city: string
  customUrl?: string
}

export interface HeroCity {
  name: string
  weather: HeroWeather
}
