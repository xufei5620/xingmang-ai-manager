import type { ChatInteractionMode, ChatPermissionMode, ChatProviderAvailability, ChatProviderOption, ChatReasoningEffortOption } from '../../../core/index'
import { providerProblem } from '../../pages/conversation/stop-notice'
import { settleSelection } from '../../pages/home/composer-state'
import type { ComposerEffort, ComposerModel, ComposerPermission, ComposerProvider, ComposerSelection } from '../../pages/home/types'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

/**
 * 会发出去的那一份选择，用接口的字段名存。界面用的 ComposerSelection 由它算出来，不反过来存：
 * Claude Code 的“计划”在菜单里跟权限放在一起，存成权限就会把客户原来选的权限弄丢。
 */
export interface ChatChoice {
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: ChatPermissionMode | null
  interactionMode: ChatInteractionMode | null
  fastMode: boolean | null
}

export const emptyChoice: ChatChoice = { modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null }

const planPermissionId = 'plan'

const logos: Readonly<Record<string, ProviderLogoName>> = {
  dsh: 'deepseek',
  deepseek: 'deepseek',
  codex: 'openai',
  claude: 'claude-code',
  'claude-code': 'claude-code',
  grok: 'grok',
  antigravity: 'antigravity',
}

export function resolveProviderLogo(providerId: string): ProviderLogoName {
  return logos[providerId] ?? 'openai'
}

const stateLabels: Readonly<Record<ChatProviderAvailability, string | undefined>> = {
  ready: undefined,
  'not-installed': '未安装',
  'not-configured': '暂不可用',
  'unsupported-on-platform': '不支持此系统',
  unavailable: '暂不可用',
}

const effortDescriptions: Readonly<Record<string, string>> = {
  off: '不进行深度推理',
  minimal: '响应最快，适合简单问题',
  low: '响应快，适合小幅修改',
  medium: '适合日常任务',
  high: '推理更充分，耗时更长',
  xhigh: '适合复杂任务',
  max: '适合高难度问题',
  ultra: '由多个子智能体协作完成',
  persistent: '适合长时间运行的任务',
}

const permissions: Readonly<Record<ChatPermissionMode, ComposerPermission>> = {
  ask: { id: 'ask', name: '请求批准', description: '每次操作前需要确认', icon: 'hand' },
  'accept-edits': { id: 'accept-edits', name: '接受编辑', description: '自动修改文件，运行命令前需要确认', icon: 'file-pen-line' },
  auto: { id: 'auto', name: '自动', description: '自动判断，有风险时需要确认', icon: 'shield-check' },
  'full-access': { id: 'full-access', name: '完全访问', description: '可访问全部文件，且不再请求确认', icon: 'shield-alert', risky: true },
}

/** 各家自己的叫法，跟官方软件里一样，客户对得上。 */
const permissionNames: Readonly<Record<string, Readonly<Partial<Record<ChatPermissionMode, Partial<ComposerPermission>>>>>> = {
  dsh: {
    ask: { name: '每次询问', description: '修改文件和运行命令前需要确认' },
    'accept-edits': { description: '直接修改项目文件并运行命令，访问项目外的文件时需要确认（仅读取时可能不询问）' },
    'full-access': { description: '可直接读写本机文件和运行命令，无需确认' },
  },
  codex: {
    ask: { name: '请求审批', description: '可直接修改和删除项目文件，联网、修改项目外的文件或运行高风险命令通常需要确认。可能读到这台电脑上的其他文件' },
    auto: { name: '替我审批', description: '自动审核请求，有风险时需要确认' },
    'full-access': { name: '完全访问权限', description: '可直接读写本机文件、运行命令和联网，无需确认' },
  },
  claude: {
    ask: { name: '手动', description: '修改文件和运行命令前需要确认' },
    'accept-edits': { description: '自动修改项目内和已授权的文件，修改其他文件或运行命令前需要确认' },
    auto: { description: '自动放行低风险操作，拦截高风险操作' },
    'full-access': { name: '跳过权限', description: '可直接读写本机文件和运行命令，提问和计划仍需您确认' },
  },
}

const planPermission: ComposerPermission = { id: planPermissionId, name: '计划', description: '先制定计划，确认后执行', icon: 'list-checks' }

function toEffort({ id, displayName }: ChatReasoningEffortOption): ComposerEffort {
  return { id, name: displayName, description: effortDescriptions[id] ?? '' }
}

function supportsPlan({ interactionModeSupport }: ChatProviderOption): boolean {
  return interactionModeSupport.supported && interactionModeSupport.modes.includes('plan')
}

export function buildPermissionOptions(providerId: string, modes: readonly ChatPermissionMode[], canPlan = false): ReadonlyArray<ComposerPermission> {
  const listed = modes.map((mode) => ({ ...permissions[mode], ...permissionNames[providerId]?.[mode] }))
  if (providerId !== 'claude' || !canPlan) return listed
  // 位置照官方菜单：排在“自动”和“跳过权限”前面。
  const before = listed.findIndex(({ id }) => id === 'auto' || id === 'full-access')
  return before < 0 ? [...listed, planPermission] : [...listed.slice(0, before), planPermission, ...listed.slice(before)]
}

export const networkAuthenticationMessage = '当前网络需要先登录认证，或请求被网络拦截。请先在浏览器中完成上网认证，或检查「网络设置」。'

function modelReadFailure({ availability, unavailableReason, displayName, models }: ChatProviderOption): string | undefined {
  if (models.length || (availability !== 'unavailable' && availability !== 'not-configured')) return
  if (availability === 'unavailable' && unavailableReason === networkAuthenticationMessage) return networkAuthenticationMessage
  switch (providerProblem(unavailableReason)) {
    case 'reinstall': return `请在星芒里重新安装 ${displayName}。`
    case 'group': return '当前账号不能使用这个分组，请改用其他 AI 或联系客服。'
    case 'no-group': return '当前无法确认 DeepSeek 模型的付款分组，请重新读取模型，或改用其他 AI。'
    case 'no-model': return `${displayName} 暂无可用模型，请改用其他 AI 或联系客服。`
    case 'invalid-key': return '当前账号的密钥已失效，请重新读取模型。'
    case 'disabled-key': return '对话用的密钥被你停用了，请在设置中启用后重新读取。'
  }
  if (availability === 'not-configured') return
  const hint = unavailableReason === '设备当前未连接网络，请先连接网络后重试。'
    ? '设备当前未连接网络，请先连接网络后重试。' : '请检查网络后重试。'
  return `${displayName} 模型读取失败，${hint}`
}

export function toComposerProvider(option: ChatProviderOption): ComposerProvider {
  const failure = modelReadFailure(option)
  const models = option.models.map((model): ComposerModel => ({
    id: model.id,
    name: model.displayName,
    acceptsImages: model.supportsImages,
    isDefault: model.isDefault,
    ...(model.contextWindowTokens === undefined ? {} : { contextThousands: Math.round(model.contextWindowTokens / 1000) }),
    ...(model.defaultReasoningEffort === undefined ? {} : { defaultEffortId: model.defaultReasoningEffort }),
  }))
  return {
    id: option.id,
    name: option.displayName,
    logo: resolveProviderLogo(option.id),
    models,
    effortsByModel: Object.fromEntries(option.models.map((model) => [model.id, (model.supportsReasoningEffort ? model.reasoningEfforts ?? [] : []).map(toEffort)])),
    permissions: option.permissionSupport.supported ? buildPermissionOptions(option.id, option.permissionSupport.modes, supportsPlan(option)) : [],
    ...(option.availability === 'ready' ? {} : { stateLabel: stateLabels[option.availability] ?? '暂不可用', unavailable: true }),
    ...(failure && { modelReadFailure: failure }),
    ...(option.availability === 'not-installed' ? { installable: true } : {}),
    ...(option.fastModeSupport.supported ? { fastMode: option.id === 'codex' ? { label: '速度', style: 'segmented' as const } : { label: '快速模式', style: 'switch' as const } } : {}),
    ...(option.skillSupport.supported ? { usesSkills: { max: option.skillSupport.maxSkillsPerMessage } } : {}),
    ...(option.id !== 'claude' && supportsPlan(option) ? { planModeLabel: '先制定计划，确认后执行' } : {}),
  }
}

/** 对话的工具已经不在清单里时用：名字和图标照样有，但发不了。 */
export function describeMissingProvider(providerId: string): ComposerProvider {
  const names: Readonly<Record<string, string>> = { dsh: 'DeepSeek', codex: 'Codex', claude: 'Claude Code', grok: 'Grok', antigravity: 'Antigravity' }
  return { id: providerId, name: names[providerId] ?? 'AI', logo: resolveProviderLogo(providerId), models: [], effortsByModel: {}, permissions: [], unavailable: true, stateLabel: '暂不可用' }
}

function listsPlanAsPermission(provider: ComposerProvider): boolean {
  return provider.permissions.some(({ id }) => id === planPermissionId)
}

/** 原来选的没有了就按界面的规矩退回，退不了就空着。列表还没读到时原样留着。 */
export function settleChoice(provider: ComposerProvider, choice: ChatChoice): ChatChoice {
  const settled = settleSelection(provider, {
    modelId: choice.modelId ?? undefined,
    effortId: choice.reasoningEffort ?? undefined,
    permissionId: choice.permissionMode ?? undefined,
    fast: Boolean(choice.fastMode),
    usedPercent: null,
  })
  const canPlan = listsPlanAsPermission(provider) || provider.planModeLabel !== undefined
  return {
    modelId: settled.modelId ?? null,
    reasoningEffort: settled.effortId ?? null,
    permissionMode: isPermissionMode(settled.permissionId) ? settled.permissionId : null,
    interactionMode: canPlan ? choice.interactionMode ?? 'default' : null,
    fastMode: provider.fastMode ? settled.fast ?? false : null,
  }
}

function isPermissionMode(id: string | undefined): id is ChatPermissionMode {
  return id !== undefined && Object.hasOwn(permissions, id)
}

export function toSelection(provider: ComposerProvider, choice: ChatChoice, usedPercent: number | null, notice?: string): ComposerSelection {
  const planning = choice.interactionMode === 'plan'
  return {
    ...(choice.modelId === null ? {} : { modelId: choice.modelId }),
    ...(choice.reasoningEffort === null ? {} : { effortId: choice.reasoningEffort }),
    // 权限没定时不显示“计划”：发送要的是权限，菜单看着选好了却发不出去更让人不明白。
    ...(choice.permissionMode === null ? {} : { permissionId: planning && listsPlanAsPermission(provider) ? planPermissionId : choice.permissionMode }),
    ...(notice === undefined ? {} : { notice }),
    fast: Boolean(choice.fastMode),
    planMode: planning && provider.planModeLabel !== undefined,
    usedPercent,
  }
}

/** 只记录菜单上确实点过的选项。用来显示的缺省值不能盖掉主程序还没读回的型号。 */
export function chosenOptions(provider: ComposerProvider, change: Partial<ComposerSelection>): ChoiceChanges {
  const fields: ChoiceChanges = {}
  if (change.modelId !== undefined) fields.modelId = change.modelId
  if (change.effortId !== undefined) fields.reasoningEffort = change.effortId
  if (change.fast !== undefined) fields.fastMode = change.fast
  if (change.planMode !== undefined) fields.interactionMode = change.planMode ? 'plan' : 'default'
  if (change.permissionId === planPermissionId) fields.interactionMode = 'plan'
  else if (isPermissionMode(change.permissionId)) {
    fields.permissionMode = change.permissionId
    if (listsPlanAsPermission(provider)) fields.interactionMode = 'default'
  }
  return fields
}

export function applySelectionChange(provider: ComposerProvider, choice: ChatChoice, change: Partial<ComposerSelection>): ChatChoice {
  return settleChoice(provider, { ...choice, ...chosenOptions(provider, change) })
}

/** DeepSeek 的选项没读到、还没选型号，不能拿列表里的第一项代客户选付款分组。 */
export function settleHomeChoice(provider: ComposerProvider, choice: ChatChoice): ChatChoice {
  const settled = settleChoice(provider, choice)
  return provider.id === 'dsh' && choice.modelId === null ? { ...settled, modelId: null, reasoningEffort: null } : settled
}

export type ChoiceChanges = Partial<ChatChoice>

/** 只交改过的那几项，没改的不带，免得把别处刚改的值又写回去。 */
export function diffChoice(before: ChatChoice, after: ChatChoice): ChoiceChanges {
  return {
    ...(before.modelId === after.modelId ? {} : { modelId: after.modelId }),
    ...(before.reasoningEffort === after.reasoningEffort ? {} : { reasoningEffort: after.reasoningEffort }),
    ...(before.permissionMode === after.permissionMode ? {} : { permissionMode: after.permissionMode }),
    ...(before.interactionMode === after.interactionMode ? {} : { interactionMode: after.interactionMode }),
    ...(before.fastMode === after.fastMode ? {} : { fastMode: after.fastMode }),
  }
}

export interface ExplicitOptions {
  modelId?: string
  reasoningEffort?: string | null
  permissionMode?: ChatPermissionMode
  interactionMode?: ChatInteractionMode
  fastMode?: boolean
}

/** 建对话、发消息、改选项时带的那几项：界面显示什么就写什么，空着的不写。 */
export function toExplicitOptions(choice: ChoiceChanges): ExplicitOptions {
  return {
    ...(choice.modelId ? { modelId: choice.modelId } : {}),
    ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
    ...(choice.permissionMode ? { permissionMode: choice.permissionMode } : {}),
    ...(choice.interactionMode ? { interactionMode: choice.interactionMode } : {}),
    ...(choice.fastMode === null || choice.fastMode === undefined ? {} : { fastMode: choice.fastMode }),
  }
}
