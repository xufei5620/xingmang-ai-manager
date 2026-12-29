import type { IconName } from '../../ui/Icon'
import type { ComposerAttachment, ComposerEffort, ComposerFolder, ComposerModel, ComposerPermission, ComposerProvider, ComposerSelection, ComposerSkill } from './types'

/** 各家给“每次都问”起的名字不一样，编号都是它。 */
const askPermissionId = 'ask'

export interface ResolvedComposer {
  model: ComposerModel | undefined
  efforts: ReadonlyArray<ComposerEffort>
  effort: ComposerEffort | undefined
  permission: ComposerPermission | undefined
}

function effortsOf(provider: ComposerProvider, model: ComposerModel | undefined): ReadonlyArray<ComposerEffort> {
  return model ? provider.effortsByModel[model.id] ?? [] : []
}

/** 只按编号找，找不到就是没选。在这里换成别的值，界面显示的就跟发出去的不一样了。 */
export function resolveComposer(provider: ComposerProvider, selection: ComposerSelection): ResolvedComposer {
  const model = provider.models.find(({ id }) => id === selection.modelId)
  const efforts = effortsOf(provider, model)
  return {
    model,
    efforts,
    effort: efforts.find(({ id }) => id === selection.effortId),
    permission: provider.permissions.find(({ id }) => id === selection.permissionId),
  }
}

export function isFlashModel(id: string | undefined): boolean {
  return id === 'deepseek-flash' || id === 'deepseek-v4-flash'
}

function settleModel(provider: ComposerProvider, modelId: string | undefined): ComposerModel | undefined {
  const { models } = provider
  // DeepSeek 的不同型号可能由不同分组扣费。只有 Flash 的这两个名字指同款，沿用菜单里的在售名。
  if (provider.id === 'dsh' && isFlashModel(modelId)) {
    return models.find(({ id }) => id === 'deepseek-flash') ?? models.find(({ id }) => id === 'deepseek-v4-flash')
  }
  const selected = models.find(({ id }) => id === modelId)
  if (provider.id === 'dsh' && modelId !== undefined) return selected
  return selected ?? models.find(({ isDefault }) => isDefault)
}

/**
 * 原来选的已经没有了，定下换成什么。给传数据的那一层用，结果要存回去再传给界面。
 * DeepSeek 选过的型号不换。别家的模型和思考强度只退回工具标明的默认值；权限只退回每次都问。
 *
 * 选项还在读、或者没读到时列表是空的，那不代表客户选的没有了：空的那一样原样留着，等读到再定。
 * 不然客户选好的会被清掉，读到以后全变成默认的。留着也不会误发，`findSendBlock` 在列表里找不到就不让发送。
 */
export function settleSelection(provider: ComposerProvider, selection: ComposerSelection): ComposerSelection {
  const model = settleModel(provider, selection.modelId)
  // 清空后下次刷新就会被当成从没选过，自动换到默认型号。
  const keepOriginal = provider.models.length === 0 || (provider.id === 'dsh' && !model && selection.modelId !== undefined)
  const efforts = effortsOf(provider, model)
  const effort = efforts.find(({ id }) => id === selection.effortId) ?? efforts.find(({ id }) => id === model?.defaultEffortId)
  const permission = provider.permissions.find(({ id }) => id === selection.permissionId) ?? provider.permissions.find(({ id }) => id === askPermissionId)
  return {
    ...selection,
    modelId: keepOriginal ? selection.modelId : model?.id,
    effortId: keepOriginal ? selection.effortId : effort?.id,
    permissionId: provider.permissions.length > 0 ? permission?.id : selection.permissionId,
    fast: Boolean(provider.fastMode && selection.fast),
    extraEffort: Boolean(provider.extraEffort && selection.extraEffort),
    planMode: Boolean(provider.planModeLabel && selection.planMode),
  }
}

/** 现在为什么不能发送。能发送时是 undefined。 */
export function findSendBlock(provider: ComposerProvider | undefined, selection: ComposerSelection, attachments: ReadonlyArray<ComposerAttachment>): string | undefined {
  if (!provider) return '请选择 AI 后再发送'
  const { model, permission } = resolveComposer(provider, selection)
  if (!model && provider.unavailable && provider.stateLabel && provider.stateLabel !== '暂不可用') return `${provider.name} ${provider.stateLabel}`
  if (!model && provider.id === 'dsh' && selection.modelId && provider.models.length) return '原模型暂不可用，请重新选择模型后再发送'
  if (!model && provider.modelReadFailure) return provider.modelReadFailure
  if (!model && provider.modelRestriction) return provider.modelRestriction
  if (!model) return provider.models.length ? '请选择模型后再发送' : `${provider.name} 暂无可用模型`
  // 读不到权限选项时，发出去会按工具自己的默认来，可能就是不问直接做。
  if (!permission) return provider.permissions.length ? '请选择权限后再发送' : `未读取到 ${provider.name} 的权限选项，暂时无法发送`
  if (!model.acceptsImages && attachments.some(({ image }) => image)) return `${model.name} 不支持图片，请移除图片或更换模型`
  return undefined
}

export interface ComposerChip {
  key: string
  icon: IconName
  label: string
  remove: 'folder' | 'attachment' | 'skill' | 'plan-mode' | 'desktop-control'
  id: string
  /** 带不上的原因，例如换了用不了技能的 AI。 */
  problem?: string
}

interface ComposerChipSource {
  folders: ReadonlyArray<ComposerFolder>
  folderId: string | null
  attachments: ReadonlyArray<ComposerAttachment>
  skills: ReadonlyArray<ComposerSkill>
  chosenSkillIds: ReadonlyArray<string>
  desktopControl: 'off' | 'ready' | 'on'
  planMode: boolean
}

/** 输入框顶上那一排：这次对话带上了什么，每一样都能单独拿掉。 */
export function buildComposerChips(source: ComposerChipSource): ReadonlyArray<ComposerChip> {
  const folder = source.folders.find(({ id }) => id === source.folderId)
  const skills = source.chosenSkillIds.flatMap((chosen) => source.skills.filter(({ id }) => id === chosen))
  return [
    ...(source.desktopControl === 'on' ? [{ key: 'desktop-control', icon: 'mouse-pointer-click', label: '电脑操控', remove: 'desktop-control', id: '' } as const] : []),
    ...(folder ? [{ key: `folder-${folder.id}`, icon: 'folder', label: folder.name, remove: 'folder', id: folder.id } as const] : []),
    ...source.attachments.map(({ id, name, icon }) => ({ key: `attachment-${id}`, icon, label: name, remove: 'attachment' as const, id })),
    ...skills.map(({ id, name, icon, unavailable }) => ({ key: `skill-${id}`, icon, label: name, remove: 'skill' as const, id, problem: unavailable })),
    ...(source.planMode ? [{ key: 'plan-mode', icon: 'list-checks', label: '计划模式', remove: 'plan-mode', id: '' } as const] : []),
  ]
}

export function formatContextSize(thousands: number): string {
  return thousands >= 1000 ? `${thousands / 1000}M` : `${thousands}K`
}
