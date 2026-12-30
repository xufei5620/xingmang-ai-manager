import type { ChatDraftExtra, ChatMessageAttachmentInput, SkillForChat } from '../../../core/index'

/** 跟着一段字选好的附件、技能、文件夹。字会替客户留着，这些留不住，只能说清少了哪几样。 */
export type DraftExtras = ReadonlyArray<ChatDraftExtra>

export interface DraftAttachmentSlot {
  readonly extra: ChatDraftExtra
  readonly image: boolean
  readonly file?: ChatMessageAttachmentInput
}

/** 历史只写着“图片”时，不能靠文件名替客户决定补哪张。 */
export function needsImageConfirmation(slot: DraftAttachmentSlot): boolean {
  return slot.image && slot.extra.name === '图片' && !slot.file
}

export const noExtras: DraftExtras = []
export const missingChoiceHint = '请先重新选择，不需要时可点“知道了”'

const kindLabels: ReadonlyArray<readonly [ChatDraftExtra['kind'], string]> = [['attachment', '附件'], ['skill', '技能'], ['folder', '工作文件夹']]
const namesShown = 3
/** 主程序只留名字的前这么多个字，回来以后要跟新选的对得上。 */
const maxNameLength = 120

export function toExtras(attachments: ReadonlyArray<ChatMessageAttachmentInput>, skills: ReadonlyArray<SkillForChat>, folderName?: string): DraftExtras {
  return [
    ...attachments.map(({ name }) => ({ kind: 'attachment', name }) as const),
    ...skills.map(({ name }) => ({ kind: 'skill', name }) as const),
    ...(folderName === undefined ? [] : [{ kind: 'folder', name: folderName } as const]),
  ].map(({ kind, name }) => ({ kind, name: name.trim().slice(0, maxNameLength) }))
}

function has(extras: DraftExtras, { kind, name }: ChatDraftExtra): boolean {
  return extras.some((extra) => extra.kind === kind && extra.name === name)
}

export function joinExtras(first: DraftExtras, second: DraftExtras): DraftExtras {
  return [...first, ...second.filter((extra) => !has(first, extra))]
}

/** 客户又选了一样的，就不用再说少了它。文件夹只有一个，选了哪个都算选过。 */
export function withoutChosen(missing: DraftExtras, chosen: DraftExtras): DraftExtras {
  return missing.filter((extra) => !(extra.kind === 'folder' ? chosen.some(({ kind }) => kind === 'folder') : has(chosen, extra)))
}

export function sameExtras(left: DraftExtras = noExtras, right: DraftExtras = noExtras): boolean {
  return left.length === right.length && left.every(({ kind, name }, index) => right[index]?.kind === kind && right[index]?.name === name)
}

/** 都还在时是 undefined。 */
export function describeMissing(missing: DraftExtras): string | undefined {
  const parts = kindLabels.flatMap(([wanted, label]) => {
    const names = new Set(missing.filter(({ kind }) => kind === wanted).map(({ name }) => name))
    if (names.size === 0) return []
    const shown = [...names].filter((name) => name !== '').slice(0, namesShown).map((name) => `“${name}”`).join('')
    return [`${label}${shown}${names.size > namesShown ? `等 ${names.size} 个` : ''}`]
  })
  return parts.length === 0 ? undefined : `${parts.join('、')}没有保留，请重新选择`
}
