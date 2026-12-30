import { describePage } from '../app/page-trail'
import { teamworkCard } from '../pages/app-center/app-presentation'
import { hasTaskDraft } from '../pages/code/task-draft'
import type { GroupChatFollowUpDraft } from '../pages/group-chat/types'
import { createGroupChatKeeper, type GroupChatKeeper } from './group-chat/group-chat-store'
import { createMailPageMemory, type MailPageMemory } from './pages/mail-controller'
import { createTeamworkStartDraftKeeper, type TeamworkStartDraftKeeper } from './pages/teamwork/start-draft'
import { unsavedWorkOf } from './unsaved-work'

// 和页面用同一份，切走、续期都还在。退出或换人以后，同一个账号再登录也会拿到新的 scope。
const mail = new WeakMap<object, MailPageMemory>()
const groups = new WeakMap<object, GroupChatKeeper>()
const teamworks = new WeakMap<object, TeamworkStartDraftKeeper>()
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

export function teamworkStartDraftOf(accountScope: object): TeamworkStartDraftKeeper {
  const keeper = teamworks.get(accountScope) ?? createTeamworkStartDraftKeeper()
  teamworks.set(accountScope, keeper)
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

function hasGroupMessage(draft: Pick<GroupChatFollowUpDraft, 'text' | 'attachments'> | null): boolean {
  return !!draft && (draft.text.trim() !== '' || draft.attachments.length > 0)
}

/** 新开的那份和追问都是每改一次就存盘，只剩没存成的要提醒。 */
function hasGroupDraft({ work, followUp, startDraft }: GroupChatKeeper): boolean {
  return (startDraft.notSaved && hasGroupMessage(work.draft)) || Object.entries(work.followUps).some(([groupId, draft]) => followUp.notSaved.has(groupId) && hasGroupMessage(draft))
}

/**
 * 只在准备离开账号时查，不把正文、文件名或邮件信息带进确认框。
 * `askedOnPage`：离开这一页的那一问已经答过了，正开着的邮件草稿不再问第二遍。
 */
export function pageDraftLabels(accountScope: object, askedOnPage = false): string[] {
  const labels: string[] = []
  if (mail.get(accountScope)?.replyWork.hasDraft() && !(askedOnPage && unsavedWorkOf(accountScope).mailDraft)) labels.push(describePage('mail'))
  const group = groups.get(accountScope)
  if (group && hasGroupDraft(group)) labels.push(describePage('group-chat'))
  if (teamworks.get(accountScope)?.atRisk()) labels.push(teamworkCard.name)
  if (hasTaskDraft(accountScope)) labels.push(describePage('coding'))
  if (pending.get(accountScope)?.size) labels.push('待发送消息')
  return labels
}

export function hasPageDraft(accountScope: object): boolean {
  return pageDraftLabels(accountScope).length > 0
}
