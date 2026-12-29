import type { SkillForChat } from '../../../core/index'
import type { ComposerProps } from '../../pages/home/Composer'
import type { ComposerProvider, ComposerSkill } from '../../pages/home/types'
import type { ChatSession, ChatSessionState } from './chat-session'

/** 一个 AI 用得了的技能，读到哪了。重新读的时候原来那份先留着。 */
export interface SkillList {
  readonly status: 'loading' | 'failed' | 'ready'
  readonly items: ReadonlyArray<SkillForChat>
  readonly failedMessage?: string
}

interface SkillSource {
  readonly provider: ComposerProvider
  readonly list: SkillList | undefined
  readonly chosen: ReadonlyArray<SkillForChat>
}

// 客户自己装的技能都用这一个图标，跟“技能插件”那一页一样。
const ownSkillArt = { icon: 'wand-sparkles', color: '#7c3aed', background: '#efe7ff' } as const

function listMissing({ provider, list, chosen }: SkillSource): ReadonlyArray<SkillForChat> {
  if (!provider.usesSkills || list?.status !== 'ready') return []
  return chosen.filter(({ id }) => !list.items.some((item) => item.id === id))
}

/** 菜单里能选的，加上选好了但现在用不了的：标签要留着并写明，不能悄悄不见。 */
export function toComposerSkills(source: SkillSource): ReadonlyArray<ComposerSkill> {
  const { provider, list, chosen } = source
  const items = provider.usesSkills ? list?.items ?? [] : []
  const missing = listMissing(source)
  return [
    ...items.map((skill) => ({ ...skill, ...ownSkillArt })),
    ...chosen.filter(({ id }) => !items.some((item) => item.id === id)).map((skill) => ({
      ...skill,
      ...ownSkillArt,
      ...(!provider.usesSkills ? { unavailable: `${provider.name} 用不了` } : missing.includes(skill) ? { unavailable: '找不到' } : {}),
    })),
  ]
}

/** 带着选好的技能为什么发不出去。发得出去、没选技能时是 undefined。 */
export function findSkillBlock(source: SkillSource): string | undefined {
  const { provider, chosen } = source
  if (chosen.length === 0) return undefined
  if (!provider.usesSkills) return `${provider.name} 暂不支持使用技能，请移除技能或更换 AI`
  if (provider.unavailable) return `${provider.name} 就绪后才能使用技能，请先移除技能`
  const [missing] = listMissing(source)
  return missing && `没有找到技能“${missing.name}”，请移除后再发送`
}

interface SkillMenuText {
  readonly status: 'loading' | 'failed' | 'unavailable' | 'ready'
  readonly message?: string
  /** 可以换成它来用技能。 */
  readonly substitute?: ComposerProvider
}

export function describeSkillMenu({ provider, list, chosen }: SkillSource, providers: ReadonlyArray<ComposerProvider>): SkillMenuText {
  if (providers.length === 0) return { status: 'loading', message: '正在读取可用的 AI' }
  if (!provider.usesSkills) {
    const substitute = providers.find(({ usesSkills }) => usesSkills)
    return { status: 'unavailable', message: `${provider.name} 暂不支持使用技能${substitute ? `，可换用 ${substitute.name}` : ''}`, substitute }
  }
  if (provider.unavailable) return { status: 'unavailable', message: `${provider.name} 就绪后才能使用技能` }
  if (list?.status === 'failed') return { status: 'failed', message: list.failedMessage ?? '技能没有读到，请稍后重试' }
  const empty = !list?.items.length
  if (list?.status !== 'ready' && empty) return { status: 'loading', message: '正在读取技能' }
  if (empty && chosen.length === 0) return { status: 'ready', message: `${provider.name} 还没有安装技能` }
  return { status: 'ready' }
}

interface SkillPropsOptions {
  readonly chat: ChatSession
  readonly state: ChatSessionState
  readonly provider: ComposerProvider
  /** null 是首页的输入框。 */
  readonly conversationId: string | null
  /** 这个 AI 用不了技能时，换成用得了的那一家。对话从头到尾是同一家，那里是另开一段。 */
  readonly switchTo?: { label(name: string): string; onSelect(providerId: string): void }
  /** 用得了技能的那一家还没装好时，去装的那一页。 */
  onOpenAgents(): void
  onOpenSkills?(): void
}

export function buildSkillProps(options: SkillPropsOptions): Pick<ComposerProps, 'skills' | 'chosenSkillIds' | 'skillMenu' | 'onSkillToggle'> & { readonly block: string | undefined } {
  const { chat, state, provider, conversationId, switchTo, onOpenAgents } = options
  const chosen = conversationId === null ? state.homeSkills : state.conversations[conversationId]?.skills ?? []
  const source = { provider, list: state.skillLists[provider.id], chosen }
  const { status, message, substitute } = describeSkillMenu(source, state.providers)
  const load = () => {
    if (provider.usesSkills && !provider.unavailable) void chat.loadSkills(provider.id)
  }
  const action = substitute && switchTo
    ? { label: switchTo.label(substitute.name), onSelect: () => substitute.unavailable ? onOpenAgents() : switchTo.onSelect(substitute.id) }
    : provider.usesSkills && provider.unavailable ? { label: '去 AI 智能体', onSelect: onOpenAgents } : undefined
  return {
    skills: toComposerSkills(source),
    chosenSkillIds: chosen.map(({ id }) => id),
    skillMenu: { status, message, action, onOpen: load, onReload: load, onOpenPage: options.onOpenSkills },
    onSkillToggle: (id) => chat.toggleSkill(conversationId, id, provider.id),
    block: findSkillBlock(source),
  }
}
