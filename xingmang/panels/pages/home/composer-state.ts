import type { IconName } from '../../ui/Icon'
import type { ComposerAttachment, ComposerEffort, ComposerFolder, ComposerModel, ComposerPermission, ComposerProvider, ComposerSelection, ComposerSkill } from './types'

export interface ResolvedComposer {
  model: ComposerModel | undefined
  efforts: ReadonlyArray<ComposerEffort>
  effort: ComposerEffort | undefined
  permission: ComposerPermission | undefined
}

/** 换了模型以后，原来的思考强度可能没有了，就落到这个模型最高的那一档。 */
export function resolveComposer(provider: ComposerProvider, selection: ComposerSelection): ResolvedComposer {
  const model = provider.models.find(({ id }) => id === selection.modelId) ?? provider.models[0]
  const efforts = model ? provider.effortsByModel[model.id] ?? [] : []
  return {
    model,
    efforts,
    effort: efforts.find(({ id }) => id === selection.effortId) ?? efforts.at(-1),
    permission: provider.permissions.find(({ id }) => id === selection.permissionId) ?? provider.permissions[0],
  }
}

export interface ComposerChip {
  key: string
  icon: IconName
  label: string
  remove: 'folder' | 'attachment' | 'skill' | 'plan-mode' | 'desktop-control'
  id: string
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
    ...skills.map(({ id, name, icon }) => ({ key: `skill-${id}`, icon, label: name, remove: 'skill' as const, id })),
    ...(source.planMode ? [{ key: 'plan-mode', icon: 'list-checks', label: '计划模式', remove: 'plan-mode', id: '' } as const] : []),
  ]
}

export function formatContextSize(thousands: number): string {
  return thousands >= 1000 ? `${thousands / 1000}M` : `${thousands}K`
}
