import { describePage } from '../app/page-trail'
import { hasTaskDraft } from '../pages/code/task-draft'
import type { GroupChatFollowUpDraft } from '../pages/group-chat/types'
import { createGroupChatKeeper, type GroupChatKeeper } from './group-chat/group-chat-store'
import { createMailPageMemory, type MailPageMemory } from './pages/mail-controller'

// 和页面用同一份，切走、续期都还在。退出或换人以后，同一个账号再登录也会拿到新的 scope。
const mail = new WeakMap<object, MailPageMemory>()
const groups = new WeakMap<object, GroupChatKeeper>()
const pending = new WeakMap<object, Set<symbol>>()

export function mailMemoryOf(accountScope: object): MailPageMemory {
  const memory = mail.get(accountScope) ?? createMailPageMemory()
  mail.set(accountScope, memory)
  return memory
}

export function groupChatKeeperOf(accountScope: object): GroupChatKeeper {
  const keeper = groups.get(accountScope) ?? createGroupChatKeeper()
  groups.set(accountScope, keeper)
  return keeper
}

/** 待发送消息的修改和补充要求可能同时写着。只记有改动，字仍在各自的输入框里。 */
export function trackPendingDraft(accountScope: object): () => void {
  const active = pending.get(accountScope) ?? new Set<symbol>()
  pending.set(accountScope, active)
  const entry = Symbol()
  active.add(entry)
  return () => { active.delete(entry) }
}

function hasGroupMessage(draft: GroupChatFollowUpDraft | null): boolean {
  return !!draft && (draft.text.trim() !== '' || draft.attachments.length > 0)
}

/** 只在准备离开账号时查，不把正文、文件名或邮件信息带进确认框。 */
export function pageDraftLabels(accountScope: object): string[] {
  const labels: string[] = []
  if (mail.get(accountScope)?.replyWork.hasDraft()) labels.push(describePage('mail'))
  const group = groups.get(accountScope)?.work
  if (group && (hasGroupMessage(group.draft) || Object.values(group.followUps).some(hasGroupMessage))) labels.push(describePage('group-chat'))
  if (hasTaskDraft(accountScope)) labels.push(describePage('coding'))
  if (pending.get(accountScope)?.size) labels.push('待发送消息')
  return labels
}

export function hasPageDraft(accountScope: object): boolean {
  return pageDraftLabels(accountScope).length > 0
}
