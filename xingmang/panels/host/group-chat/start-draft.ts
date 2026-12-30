import type { GroupChatMemberOption, GroupChatStartDraft, GroupChatStartInput } from '../../../core/group-chat-contract'
import type { GroupChatDraft } from '../../pages/group-chat/types'
import { imageChips, uniqueImages } from './follow-up-drafts'
import type { GroupChatDomain, GroupChatKeeper } from './group-chat-store'

export const startDraftSaveFailure = '这段内容没能保存到电脑，退出账号或关闭星芒后可能丢失'

/** 新建那一页写了一半的，每改一次就交给主进程存。跟着这一次登录走，切页时保留。 */
export interface StartDraftMemory {
  /** 这次登录里读过一次就不再读：开成以后框里就该是空的。 */
  loaded: boolean
  latest: GroupChatStartDraft | null
  /** 最后一版没存成，现在退出就没了。 */
  notSaved: boolean
  saving?: boolean
}

export function createStartDraftMemory(): StartDraftMemory {
  return { loaded: false, latest: null, notSaved: false }
}

/** 存草稿和真的开始用同一份内容算编号：开成以后，晚到的同一份草稿就认得出来。 */
export function toStartInput(keeper: GroupChatKeeper, draft: GroupChatDraft, members: readonly GroupChatMemberOption[]): Omit<Required<GroupChatStartInput>, 'clientRequestId'> {
  const available = new Set(members.filter((member) => member.available).map(({ providerId }) => providerId))
  return {
    text: draft.text,
    // 选好以后变得不能用的，界面上已经不显示成选中了。
    providerIds: draft.providerIds.filter((id) => available.has(id)),
    folder: draft.folder,
    includeSecretFiles: draft.includeSecretFiles,
    downloadCloudFiles: draft.downloadCloudFiles,
    attachments: draft.attachments.flatMap(({ id }) => keeper.images.get(id) ?? []),
  }
}

/** 只让最后一版的结果说话。没存成的只提醒一次，存成以后再没存成才再说。 */
export async function saveStartDraft(keeper: GroupChatKeeper, domain: GroupChatDomain, draft: GroupChatStartDraft, notify: (text: string) => void): Promise<void> {
  const memory = keeper.startDraft
  memory.latest = draft
  memory.saving = true
  keeper.draftChanged?.()
  let result: Awaited<ReturnType<GroupChatDomain['saveStartDraft']>> | undefined
  try {
    result = await domain.saveStartDraft(draft)
  } catch {
    // 原始错误可能带路径，不给客户看。
  }
  if (keeper.startDraft !== memory || memory.latest !== draft) return
  const told = memory.notSaved
  memory.saving = false
  memory.notSaved = !result?.ok
  keeper.draftChanged?.()
  // 登录续期时旧接口接不住，回到这一页会再存一次，先不吓人。
  if (result?.ok || told || result?.error.code === 'ACCOUNT_SWITCHED') return
  notify(startDraftSaveFailure)
}

/** 点过发送的那一份原样再发，仍用当时的编号，中间改过又改回来也一样。别的每改一次换一个。 */
export function startRequestOf(keeper: GroupChatKeeper, input: Omit<GroupChatStartInput, 'clientRequestId'>, createId: () => string): { readonly content: string; readonly id: string } {
  const content = JSON.stringify(input)
  for (const key of ['start', 'start-draft']) {
    const known = keeper.requests.get(key)
    if (known?.content === content) return known
  }
  const request = { content, id: createId() }
  keeper.requests.set('start-draft', request)
  return request
}

/** 开成了，主进程那边也清掉了。 */
export function forgetStartDraft(keeper: GroupChatKeeper): void {
  keeper.requests.delete('start')
  keeper.requests.delete('start-draft')
  keeper.startDraft = { ...createStartDraftMemory(), loaded: true }
  keeper.draftChanged?.()
}

/** 点过的「仍要提供」「下载并使用」不带回来，发出去以前再问一次。 */
export function restoreStartDraft(keeper: GroupChatKeeper, members: readonly GroupChatMemberOption[], saved: GroupChatStartDraft): GroupChatDraft {
  const images = uniqueImages(saved.attachments)
  for (const image of images) keeper.images.set(image.attachmentId, image)
  const draft: GroupChatDraft = {
    text: saved.text, providerIds: saved.providerIds, folder: saved.folder, attachments: imageChips(images), includeSecretFiles: false, downloadCloudFiles: false,
  }
  keeper.startDraft = { loaded: true, latest: saved, notSaved: false }
  // 上次点了发送、还没收到回话就关掉的，原样再发仍用原来的编号，不会开成两个。
  keeper.requests.set('start', { content: JSON.stringify(toStartInput(keeper, draft, members)), id: saved.clientRequestId })
  return draft
}
