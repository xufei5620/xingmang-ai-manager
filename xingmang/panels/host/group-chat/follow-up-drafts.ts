import type { ChatMessageAttachmentInput } from '../../../core/chat-contract'
import type { GroupChatFollowUpDraft as SavedDraft, GroupChatView } from '../../../core/group-chat-contract'
import type { GroupChatFollowUp, GroupChatFollowUpDraft } from '../../pages/group-chat/types'
import type { ComposerAttachment } from '../../pages/home/types'
import type { GroupChatDomain, GroupChatKeeper } from './group-chat-store'

export const emptyFollowUp: GroupChatFollowUpDraft = { text: '', attachments: [] }
const saveFailure = '追问草稿没能保存到电脑，退出账号或关闭星芒后可能丢失'

/** 跟账号走。页面换过以后，旧页面只交回结果，刷新和提示都交给现在这一页。 */
export interface FollowUpMemory {
  readonly saving: Set<string>
  readonly changed?: () => void
  readonly drafts: Map<string, SavedDraft>
  readonly pending: Map<string, SavedDraft>
  readonly accepted: Map<string, GroupChatView>
  readonly notSaved: Set<string>
  readonly errors: Map<string, string>
  page?: {
    domain: GroupChatDomain
    refresh(groupId: string): void
  }
}

export function createFollowUpMemory(changed?: () => void): FollowUpMemory {
  return { drafts: new Map(), pending: new Map(), accepted: new Map(), notSaved: new Set(), errors: new Map(), saving: new Set(), changed }
}

export function uniqueImages(images: readonly ChatMessageAttachmentInput[], existing: readonly ComposerAttachment[] = []): ChatMessageAttachmentInput[] {
  const known = new Set(existing.map(({ id }) => id))
  return images.filter(({ attachmentId }) => {
    if (known.has(attachmentId)) return false
    known.add(attachmentId)
    return true
  })
}

export function imageChips(images: readonly ChatMessageAttachmentInput[]): ComposerAttachment[] {
  return images.map(({ attachmentId, name }) => ({ id: attachmentId, name, icon: 'image', image: true }))
}

function contentOf({ text, attachments, target }: Pick<SavedDraft, 'text' | 'attachments' | 'target'>): string {
  const images = attachments.map(({ attachmentId, name, kind, mimeType, sizeBytes }) => [attachmentId, name, kind, mimeType, sizeBytes])
  return JSON.stringify([text, images, target?.providerIds, target?.references.map(({ providerId, version }) => [providerId, version])])
}

function imagesOf(keeper: GroupChatKeeper, attachments: readonly ComposerAttachment[]): ChatMessageAttachmentInput[] {
  return attachments.flatMap(({ id, name }) => {
    const image = keeper.images.get(id)
    return image ? [{ ...image, name }] : []
  })
}

/** 发出去、删空以后，框里还勾着刚才那几家。 */
function emptied({ chosenIds }: Pick<GroupChatFollowUpDraft, 'chosenIds'> = {}): GroupChatFollowUpDraft {
  return chosenIds ? { ...emptyFollowUp, chosenIds } : emptyFollowUp
}

function choiceOf({ chosenIds, unconfirmed }: Pick<GroupChatFollowUpDraft, 'chosenIds' | 'unconfirmed'>): Pick<SavedDraft, 'chosenIds' | 'unconfirmed'> {
  return { ...(chosenIds && { chosenIds }), ...(unconfirmed && { unconfirmed: true }) }
}

function display(keeper: GroupChatKeeper, groupId: string, draft: GroupChatFollowUpDraft): void {
  keeper.work = { ...keeper.work, followUps: { ...keeper.work.followUps, [groupId]: draft } }
}

export function restoreFollowUps(keeper: GroupChatKeeper, groups: readonly GroupChatView[], saved: readonly SavedDraft[]): void {
  const visible = new Set(groups.map(({ groupId }) => groupId))
  for (const draft of saved) {
    const { groupId, text, clientRequestId } = draft
    // 读盘时可能还在等回执，也可能刚收到了。输入框即使留空也是这次登录里的新状态。
    if (!visible.has(groupId) || keeper.work.followUps[groupId]) continue
    const attachments = uniqueImages(draft.attachments)
    for (const image of attachments) keeper.images.set(image.attachmentId, image)
    const restored = { ...draft, attachments }
    keeper.followUp.drafts.set(groupId, restored)
    if (draft.target) keeper.requests.set(groupId, { content: contentOf(restored), id: clientRequestId })
    // 勾的人也要还原。按整组算的话，原来只问一家的话会发给每一家，多扣几份钱。
    const chosenIds = draft.chosenIds ?? draft.target?.providerIds
    display(keeper, groupId, { text, attachments: imageChips(attachments), ...choiceOf({ chosenIds, unconfirmed: Boolean(draft.target) || draft.unconfirmed }) })
  }
}

export function forgetFollowUp(keeper: GroupChatKeeper, groupId: string): void {
  const { drafts, pending, accepted, notSaved, errors } = keeper.followUp
  drafts.delete(groupId)
  pending.delete(groupId)
  accepted.delete(groupId)
  notSaved.delete(groupId)
  errors.delete(groupId)
  keeper.requests.delete(groupId)
  const { [groupId]: _gone, ...followUps } = keeper.work.followUps
  keeper.work = { ...keeper.work, followUps }
  keeper.followUp.saving.delete(groupId)
  keeper.draftChanged?.()
}

function releaseSentImages(keeper: GroupChatKeeper, sent: SavedDraft): void {
  if (!sent.attachments.length) return
  // 同一张图片可以同时加在多处，别把另一份草稿发送时需要的原图编号一起删了。
  const used = new Set(keeper.work.draft?.attachments.map(({ id }) => id))
  for (const { attachments } of Object.values(keeper.work.followUps)) for (const { id } of attachments) used.add(id)
  for (const { attachments } of keeper.followUp.pending.values()) for (const { attachmentId } of attachments) used.add(attachmentId)
  for (const { attachmentId } of sent.attachments) if (!used.has(attachmentId)) keeper.images.delete(attachmentId)
}

function clearSaveFailure(memory: FollowUpMemory, groupId: string): void {
  memory.saving.delete(groupId)
  memory.notSaved.delete(groupId)
  memory.changed?.()
  if (memory.errors.get(groupId) === saveFailure) memory.errors.delete(groupId)
}

/** 每次编辑立即交给主进程，关窗前不用等页面上的计时器。只让最后一版的保存结果报错。 */
async function save(memory: FollowUpMemory, domain: GroupChatDomain, draft: SavedDraft): Promise<boolean> {
  const { groupId } = draft
  memory.drafts.set(groupId, draft)
  memory.saving.add(groupId)
  memory.changed?.()
  let result
  try {
    result = await domain.saveFollowUpDraft(draft)
  } catch {
    // 不把可能带路径的原始错误带到提示里。
  }
  if (memory.drafts.get(groupId) !== draft) return false
  if (result?.ok) {
    clearSaveFailure(memory, groupId)
    return true
  }
  if (result?.error.code === 'ACCOUNT_SWITCHED' && memory.page && memory.page.domain !== domain) {
    return save(memory, memory.page.domain, draft)
  }
  memory.saving.delete(groupId)
  const told = memory.notSaved.has(groupId)
  memory.notSaved.add(groupId)
  memory.changed?.()
  if (told || result?.error.code === 'ACCOUNT_SWITCHED') return false
  memory.errors.set(groupId, saveFailure)
  memory.page?.refresh(groupId)
  return false
}

/** 旧接口没接住最后一次编辑时，可以补存。这里绝不补发追问。 */
export function retryFollowUpSaves(memory: FollowUpMemory, domain: GroupChatDomain): void {
  for (const groupId of memory.notSaved) {
    const draft = memory.drafts.get(groupId)
    if (draft) void save(memory, domain, draft)
  }
}

export function editFollowUp(keeper: GroupChatKeeper, domain: GroupChatDomain, createId: () => string, groupId: string, draft: GroupChatFollowUpDraft): void {
  const memory = keeper.followUp
  const previous = memory.drafts.get(groupId)
  const shown = keeper.work.followUps[groupId]
  const attachments = imagesOf(keeper, draft.attachments)
  const blank = !draft.text && !attachments.length
  display(keeper, groupId, blank ? emptied(draft) : draft)
  // 框里本来就没有内容，只是改了勾选。磁盘上可能是正在发的那一句，不能拿空的盖掉它。
  if (blank && !shown?.text && !shown?.attachments.length) return
  const next = { groupId, text: draft.text, attachments, ...choiceOf(draft) }
  // 字和图都没动，只改了勾选：上次发给谁、用的哪个编号还要留着核对。
  if (previous?.target && contentOf({ ...next, target: previous.target }) === contentOf(previous)) {
    void save(memory, domain, { ...next, clientRequestId: previous.clientRequestId, target: previous.target })
    return
  }
  const clientRequestId = previous && !previous.target ? previous.clientRequestId : createId()
  void save(memory, domain, { ...next, clientRequestId })
}

function restoreFailed(keeper: GroupChatKeeper, sent: SavedDraft, domain: GroupChatDomain, createId: () => string, uncertain: boolean): void {
  const { target: _sentTo, ...plain } = sent
  const { groupId, text, attachments } = sent
  const next = keeper.work.followUps[groupId]
  if (!next?.text && !next?.attachments.length) {
    display(keeper, groupId, { text, attachments: imageChips(attachments), ...choiceOf({ chosenIds: next?.chosenIds ?? sent.chosenIds }) })
    // 明确没发出去的不再记收件人，重开以后不会说成可能已发出。
    if (!uncertain) void save(keeper.followUp, domain, { ...plain, clientRequestId: createId() })
    else if (keeper.followUp.drafts.get(groupId) !== sent) void save(keeper.followUp, domain, sent)
    return
  }
  // 只把原来的字放回来，不替客户再发一次。保留粘贴代码的首行缩进和结尾空白。
  const images = uniqueImages([...attachments, ...imagesOf(keeper, next.attachments)])
  editFollowUp(keeper, domain, createId, groupId, {
    text: next.text ? text + (text.endsWith('\n') ? '' : '\n') + next.text : text,
    attachments: imageChips(images),
    ...choiceOf({ chosenIds: next.chosenIds, unconfirmed: uncertain || next.unconfirmed }),
  })
}

export async function sendFollowUp(keeper: GroupChatKeeper, domain: GroupChatDomain, createId: () => string, groupId: string, input: GroupChatFollowUp): Promise<void> {
  const memory = keeper.followUp
  if (memory.pending.has(groupId)) return
  const current = keeper.work.followUps[groupId]
  const { text, providerIds, references, replacePreviewIds } = input
  if (current && (current.text !== text || current.attachments.length !== input.attachments.length || current.attachments.some(({ id }, index) => id !== input.attachments[index].id))) return
  const attachments = imagesOf(keeper, input.attachments)
  if (attachments.length !== input.attachments.length) {
    memory.errors.set(groupId, '有图片暂时读不出来，请重新添加后再发送')
    memory.page?.refresh(groupId)
    return
  }
  const previous = memory.drafts.get(groupId)
  const draft = { groupId, text, attachments, target: { providerIds, references }, ...choiceOf({ chosenIds: current?.chosenIds }) }
  const content = contentOf(draft)
  const known = keeper.requests.get(groupId)
  const clientRequestId = known?.content === content ? known.id : previous && !previous.target ? previous.clientRequestId : createId()
  const sent = { ...draft, clientRequestId }
  keeper.requests.set(groupId, { content, id: clientRequestId })
  memory.pending.set(groupId, sent)
  // 先将这次的编号和接收方交给主进程，再发消息。成功时它只清同一编号，不碰后来写的下一句。
  const saved = save(memory, domain, sent)
  display(keeper, groupId, emptied(current))
  memory.page?.refresh(groupId)
  let result
  try {
    result = await domain.followUp({ groupId, clientRequestId, text, providerIds, references, attachments, ...(replacePreviewIds ? { replacePreviewIds } : {}) })
  } catch {
    // 没收到回话不等于没发出去，手动再试必须沿用编号。
  }
  const active = () => keeper.followUp === memory && memory.pending.get(groupId) === sent
  if (!active()) return
  const uncertain = !result || !result.ok && ['UNAVAILABLE', 'SEND_UNCONFIRMED', 'ACCOUNT_SWITCHED'].includes(result.error.code)
  // 只核对已写入、且还没被下一句替换的原稿。查不到这条记录也不把它报成成功。
  let cleared = false
  if (uncertain && await saved && active() && memory.drafts.get(groupId) === sent) {
    const checked = await (memory.page?.domain ?? domain).listFollowUpDrafts().catch(() => undefined)
    if (!active()) return
    cleared = memory.drafts.get(groupId) === sent && checked?.ok === true && !checked.data.some((draft) => draft.groupId === groupId)
  }
  if (!active()) return
  memory.pending.delete(groupId)
  if (result?.ok || cleared) {
    if (memory.drafts.get(groupId) === sent) {
      memory.drafts.delete(groupId)
      clearSaveFailure(memory, groupId)
    }
    releaseSentImages(keeper, sent)
    if (result?.ok) {
      keeper.requests.delete(groupId)
      memory.accepted.set(groupId, result.data)
    }
  } else {
    restoreFailed(keeper, sent, memory.page?.domain ?? domain, createId, uncertain)
    if (result?.error.code !== 'ACCOUNT_SWITCHED') memory.errors.set(groupId, result?.error.customerMessage ?? '还不能确认追问是否发出，请先查看群聊记录')
  }
  if (uncertain) display(keeper, groupId, { ...keeper.work.followUps[groupId], unconfirmed: true })
  memory.changed?.()
  memory.page?.refresh(groupId)
}
